#!/usr/bin/env bun
/**
 * pi-web spike 3 — prove herdr PUSHES events (no polling), and measure the
 * agent-exit detection lag that D3/D5 key off.
 *
 *     bun scripts/pi-web-probe-events.ts
 *
 * MEASURED CONNECTION MODEL (herdr 0.9.3, this spike — it shapes everything):
 *   - A regular RPC (`session.snapshot`, `agent.start`, …) is ONE-SHOT: the
 *     server replies once and closes the connection. A second request on the
 *     same connection gets EPIPE.
 *   - `events.subscribe` is the exception: its reply arrives, the connection
 *     STAYS OPEN, and events are pushed as `{event, data}` frames. But that
 *     connection is PUSH-ONLY — a regular request sent on it gets no reply.
 *   - Therefore a subscription does NOT multiplex with requests on one
 *     connection (design D8 / plan step 11 assumed it did). The daemon needs a
 *     persistent subscription connection for pushes PLUS one-shot connections
 *     (or the CLI) for requests. This script uses both and prints the proof.
 *
 * Flow:
 *   1. one-shot `tab.create` a dedicated spike tab → root pane id.
 *   2. open a SUBSCRIPTION connection; `events.subscribe` to
 *      `pane.agent_status_changed` (pane-scoped: requires pane_id) plus the
 *      global lifecycle events (`pane.agent_detected/exited/closed`).
 *   3. one-shot `agent.start` a throwaway pi agent in that pane.
 *   4. one-shot `agent.prompt` to drive it to `working`; `agent.send_keys esc`
 *      to interrupt back toward `idle`.
 *   5. one-shot `session.snapshot` on a SEPARATE connection while the
 *      subscription is live (the closest honest form of "interleave" — the
 *      subscribed connection itself cannot answer requests).
 *   6. one-shot `agent.send_keys ctrl+d` to exit, then poll `agent.get` until
 *      `agent_not_found`; print the lag from the last `agent_status_changed`
 *      push to `agent_not_found` (D3 grace / D5 "wait for herdr's own state").
 *   7. one-shot `pane.close` (tears the tab down).
 *
 * Every push is printed with a wall clock. Standalone: node: builtins only;
 * shebang ⇒ check.sh parses it as a CLI entrypoint, never imports it. All
 * panes/tabs created here are closed in `finally`.
 */
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import net from "node:net";

const T0 = Date.now();
const ms = (): number => Date.now() - T0;
const iso = (): string => new Date().toISOString().slice(11, 23);
const sleep = (n: number): Promise<void> => new Promise((r) => setTimeout(r, n));

interface Frame {
	readonly raw: string;
	readonly json: Record<string, unknown> | null;
}

/** herdr serves one request per connection, then closes it (measured). Each
 *  request therefore opens its own connection, writes one NDJSON line, and
 *  reads the first reply line. Never hangs: a timeout bounds the wait. */
function oneShot(pipeName: string, method: string, params: Record<string, unknown>, timeoutMs = 20_000): Promise<Frame> {
	return new Promise<Frame>((resolve, reject) => {
		const sock = net.connect(pipeName);
		let buf = "";
		let settled = false;
		const id = `osc-${method.replace(/\./g, "_")}`;
		const finish = (fn: () => void): void => {
			if (settled) return;
			settled = true;
			clearTimeout(timer);
			fn();
			try {
				sock.destroy();
			} catch {
				// best effort
			}
		};
		const timer = setTimeout(() => finish(() => reject(new Error(`oneShot ${method}: TIMEOUT after ${timeoutMs}ms`))), timeoutMs);
		sock.on("connect", () => sock.write(JSON.stringify({ id, method, params }) + "\n"));
		sock.on("data", (chunk: Buffer) => {
			buf += chunk.toString("utf8");
			const nl = buf.indexOf("\n");
			if (nl >= 0) {
				const raw = buf.slice(0, nl);
				let json: Record<string, unknown> | null = null;
				try {
					const parsed: unknown = JSON.parse(raw);
					if (typeof parsed === "object" && parsed !== null) json = parsed as Record<string, unknown>;
				} catch {
					json = null;
				}
				finish(() => resolve({ raw, json }));
			}
		});
		sock.on("error", (err: Error) => finish(() => reject(new Error(`oneShot ${method}: ${err.message}`))));
	});
}

/** Unwrap a one-shot reply: throws on a transport error or an `{error}` body. */
async function call(pipeName: string, method: string, params: Record<string, unknown>, timeoutMs = 20_000): Promise<Record<string, unknown>> {
	const frame = await oneShot(pipeName, method, params, timeoutMs);
	if (!frame.json) throw new Error(`${method}: reply is not JSON: ${frame.raw.slice(0, 120)}`);
	const err = frame.json["error"];
	if (err !== undefined) throw new Error(`${method}: ${JSON.stringify(err)}`);
	const result = frame.json["result"];
	if (typeof result !== "object" || result === null) throw new Error(`${method}: no result object`);
	return result as Record<string, unknown>;
}

/** herdr CLI `agent get` — the repo's proven seam for reading the structured
 *  `agent_not_found` code (used for the absence poll, not for events). */
function cliAgentNotFound(target: string): boolean {
	let raw = "";
	try {
		raw = execFileSync("herdr", ["agent", "get", target], { encoding: "utf8", timeout: 10_000 });
	} catch (e) {
		const ex = e as { stdout?: string; stderr?: string };
		raw = `${ex.stdout ?? ""}${ex.stderr ?? ""}`;
	}
	try {
		const j = JSON.parse(raw) as { error?: { code?: string } };
		return j.error?.code === "agent_not_found";
	} catch {
		return false;
	}
}

/** herdr CLI `pane get` — reads the pane's live status (confirms the pane persists
 *  after its agent exits, and reports what herdr sees post-exit). */
function cliPaneStatus(pane: string): string {
	let raw = "";
	try {
		raw = execFileSync("herdr", ["pane", "get", pane], { encoding: "utf8", timeout: 10_000 });
	} catch {
		return "pane_not_found";
	}
	try {
		const j = JSON.parse(raw) as { result?: { pane?: { status?: string }; status?: string }; pane?: { status?: string } };
		return j.result?.pane?.status ?? j.pane?.status ?? j.result?.status ?? "?";
	} catch {
		return "?";
	}
}

function pick(obj: unknown, path: string[]): string | undefined {
	let cur: unknown = obj;
	for (const key of path) {
		if (typeof cur !== "object" || cur === null) return undefined;
		cur = (cur as Record<string, unknown>)[key];
	}
	return typeof cur === "string" ? cur : undefined;
}

function randomName(prefix: string): string {
	return `${prefix}${Math.floor(Math.random() * 0xffff).toString(16).padStart(4, "0")}`;
}

interface PushRow {
	t: number;
	event: string;
	paneId: string | undefined;
	status: string | undefined;
}

async function main(): Promise<void> {
	const envPath = process.env.HERDR_SOCKET_PATH;
	if (!envPath) throw new Error("HERDR_SOCKET_PATH is not set");
	const pipeName = `\\\\.\\pipe\\${envPath}`;
	const workspaceId = process.env.HERDR_WORKSPACE_ID;

	const pushes: PushRow[] = [];
	let sub: net.Socket | undefined;
	let paneId: string | undefined;
	let tabId: string | undefined;
	let agentName: string | undefined;

	const onPush = (frame: Record<string, unknown>): void => {
		const event = typeof frame["event"] === "string" ? (frame["event"] as string) : typeof frame["type"] === "string" ? (frame["type"] as string) : "?";
		const data = (typeof frame["data"] === "object" && frame["data"] !== null ? frame["data"] : frame) as Record<string, unknown>;
		const pid = typeof data["pane_id"] === "string" ? (data["pane_id"] as string) : undefined;
		const status = typeof data["agent_status"] === "string" ? (data["agent_status"] as string) : undefined;
		pushes.push({ t: ms(), event, paneId: pid, status });
		console.log(`[t+${String(ms()).padStart(5)}ms ${iso()}] PUSH ${event} pane=${pid ?? "-"} status=${status ?? "-"}`);
	};

	try {
		// 1. one-shot tab.create (the pane-scoped subscription needs its pane_id).
		const tabRes = await call(pipeName, "tab.create", { workspace_id: workspaceId ?? null, label: "pi-web-spike", focus: false });
		tabId = pick(tabRes, ["tab", "tab_id"]);
		paneId = pick(tabRes, ["root_pane", "pane_id"]);
		console.log(`[t+${ms()}ms] tab.create → tab_id=${tabId} root_pane=${paneId} type=${pick(tabRes, ["type"])}`);
		if (!paneId) throw new Error("tab.create returned no root_pane.pane_id");

		// 2. subscription connection (stays open; push-only). ONE data handler for
		//    the life of the connection: the subscribe reply (id "sub-1") resolves
		//    this block; every other frame is a push and goes to onPush.
		sub = net.connect(pipeName);
		await new Promise<void>((resolve, reject) => {
			sub!.once("connect", resolve);
			sub!.once("error", reject);
		});
		let bufAcc = "";
		let resolveSub: ((v: Record<string, unknown>) => void) | undefined;
		const subReply = new Promise<Record<string, unknown>>((res) => {
			resolveSub = res;
		});
		sub.on("data", (chunk: Buffer) => {
			bufAcc += chunk.toString("utf8");
			let nl = bufAcc.indexOf("\n");
			while (nl >= 0) {
				const line = bufAcc.slice(0, nl).trim();
				bufAcc = bufAcc.slice(nl + 1);
				nl = bufAcc.indexOf("\n");
				if (!line) continue;
				let parsed: unknown;
				try {
					parsed = JSON.parse(line);
				} catch {
					continue;
				}
				if (typeof parsed !== "object" || parsed === null) continue;
				const obj = parsed as Record<string, unknown>;
				if (obj["id"] === "sub-1" && resolveSub !== undefined) {
					const done = resolveSub;
					resolveSub = undefined;
					done((obj["result"] as Record<string, unknown>) ?? {});
					continue;
				}
				onPush(obj);
			}
		});
		sub.write(
			JSON.stringify({
				id: "sub-1",
				method: "events.subscribe",
				params: { subscriptions: [{ type: "pane.agent_status_changed", pane_id: paneId }, { type: "pane.agent_detected" }, { type: "pane.exited" }, { type: "pane.closed" }] },
			}) + "\n",
		);
		const subRes = await Promise.race([subReply, sleep(8_000).then((): Record<string, unknown> => {
			throw new Error("events.subscribe TIMEOUT");
		})]);
		console.log(`[t+${ms()}ms] events.subscribe → ${JSON.stringify(subRes).slice(0, 120)} (connection stays OPEN for pushes)`);

		// 3. one-shot agent.start.
		agentName = randomName("piwebev");
		const startRes = await call(pipeName, "agent.start", { name: agentName, kind: "pi", pane_id: paneId, args: ["--approve"], timeout_ms: 60_000 }, 75_000);
		console.log(`[t+${ms()}ms] agent.start → type=${pick(startRes, ["type"])} status=${pick(startRes, ["agent", "agent_status"])} ready=${pick(startRes, ["agent", "interactive_ready"])} argv=${JSON.stringify(startRes["argv"])}`);

		// The socket agent.start returns as soon as the launch is accepted
		// (status=unknown, ready unset); unlike the CLI `agent start` it does NOT
		// block until interactive-ready. Poll agent.get until herdr reports a real
		// state — the daemon's socket-first path has to do this itself.
		let readyStatus = pick(startRes, ["agent", "agent_status"]) ?? "unknown";
		for (let i = 0; i < 90 && readyStatus === "unknown"; i++) {
			await sleep(500);
			try {
				const g = await call(pipeName, "agent.get", { target: paneId }, 10_000);
				const st = pick(g, ["agent", "agent_status"]);
				if (st !== undefined && st !== "unknown") readyStatus = st;
			} catch {
				// agent_not_found while the agent is still registering — keep polling
			}
			if (i % 8 === 0) console.log(`[t+${ms()}ms]   waiting ready… status=${readyStatus}`);
		}
		console.log(`[t+${ms()}ms] agent ready: status=${readyStatus}`);

		// 4. drive to working, then interrupt with Esc.
		// MEASURED PROMPT PATH (herdr 0.9.3 / Windows / pi TUI) — the only form that
		// actually starts a turn. `agent.prompt` stages the text in pi's composer and
		// the submitting Enter is LOST; and the socket `pane.send_keys` accepts
		// enter/Enter/Return with `{"type":"ok"}` while silently dropping them (a
		// character key like "M" does land, so the drop is Enter-specific).
		// Proven recipe: stage with socket `pane.send_text`, then submit with the
		// CLI `herdr agent send-keys <pane> enter` — which does land. Proof used
		// below: pi's session JSONL appears on disk with the prompt and a reply.
		const sessionsDir = path.join(os.homedir(), ".pi", "agent", "sessions", "--C--Users-diept-.pi--");
		const seenJsonl = new Set<string>(fs.existsSync(sessionsDir) ? fs.readdirSync(sessionsDir).filter((f) => f.endsWith(".jsonl")) : []);
		await call(pipeName, "pane.send_text", { pane_id: paneId, text: "Think carefully, then write one short sentence about named pipes. Do not use tools." });
		const promptAt = ms();
		console.log(`[t+${promptAt}ms] pane.send_text staged the composer (no Enter is delivered by it)`);
		await sleep(600);
		const submitAt = ms();
		// A single Enter is a RACE here: measured, one `enter` after staging often does
		// not submit, while a few spaced Enters do (the same race the repo's own
		// subagent-herdr extension codes around with PROMPT_RECOVERY_ATTEMPTS). The
		// daemon must treat submission as "send Enter, verify, retry bounded".
		// REPRODUCED RECIPE (measured 5× on this host): stage the composer with socket
		// `pane.send_text`, let the TUI settle, then fire repeated CLI Enters until the
		// turn is VERIFIED to have started. A single Enter — and the socket
		// `pane.send_keys` Enter arm, and `agent.prompt`'s own encoded Enter — are all
		// lost often enough that submission must be verified, never assumed. Success
		// is proven here by pi's session JSONL appearing with the prompt + a reply.
		await sleep(8_000);
		for (let i = 0; i < 4; i++) {
			execFileSync("herdr", ["agent", "send-keys", paneId, "enter"], { encoding: "utf8", timeout: 20_000 });
			await sleep(2_000);
		}
		console.log(`[t+${submitAt}ms] staged + 8s settle + CLI enter ×4 → submission attempted`);
		// Delivery proof, the honest kind: pi writes a session JSONL only when a turn
		// really starts, so a new file carrying our prompt is the receipt.
		let delivered = "";
		for (let i = 0; i < 40 && !delivered; i++) {
			await sleep(500);
			try {
				for (const f of fs.readdirSync(sessionsDir)) {
					if (!f.endsWith(".jsonl") || seenJsonl.has(f)) continue;
					if (fs.readFileSync(path.join(sessionsDir, f), "utf8").includes("named pipes")) { delivered = f; break; }
				}
			} catch { /* dir not readable yet */ }
		}
		console.log(`[t+${ms()}ms] DELIVERY PROOF: ${delivered ? `new session JSONL ${delivered} carries the prompt → the turn really ran` : "NO new session JSONL → the prompt did NOT reach pi"}`);
		// Poll agent.get for the real status the pushes may not carry: does herdr
		// EVER report a pi pane as "working"? The web UI's live status depends on it.
		const seenStatus = new Set<string>();
		for (let i = 0; i < 24; i++) {
			await sleep(250);
			try {
				const g = await call(pipeName, "agent.get", { target: paneId }, 10_000);
				const st = pick(g, ["agent", "agent_status"]);
				if (st !== undefined) seenStatus.add(st);
			} catch {
				seenStatus.add("not_found");
			}
			if (pushes.some((p) => p.paneId === paneId && p.status === "working")) break;
			if (seenStatus.has("working")) break;
		}
		console.log(`[t+${ms()}ms] statuses agent.get reported after prompt: {${[...seenStatus].join(", ")}}; working pushes: ${pushes.filter((p) => p.status === "working").length}`);
		execFileSync("herdr", ["agent", "send-keys", paneId, "esc"], { encoding: "utf8", timeout: 20_000 });
		console.log(`[t+${ms()}ms] CLI agent send-keys esc (interrupt)`);
		await sleep(1_500);

		// 5. interleave a snapshot on a SEPARATE connection while subscribed.
		const snap = await call(pipeName, "session.snapshot", {});
		console.log(`[t+${ms()}ms] session.snapshot on a SEPARATE connection while subscribed → version=${pick(snap, ["snapshot", "version"])} (same-connection multiplexing is NOT supported — see header)`);

		// 6. exit + measure the detection lag.
		const exitAt = ms();
		execFileSync("herdr", ["agent", "send-keys", paneId, "ctrl+d"], { encoding: "utf8", timeout: 20_000 });
		console.log(`[t+${exitAt}ms] CLI agent send-keys ctrl+d (exit; measuring agent_not_found lag)`);
		let notFoundAt = -1;
		const exitStatuses = new Set<string>();
		for (let i = 0; i < 60; i++) {
			await sleep(200);
			if (cliAgentNotFound(paneId)) {
				notFoundAt = ms();
				console.log(`[t+${notFoundAt}ms] agent.get → agent_not_found (first observed)`);
				break;
			}
			try {
				const g = await call(pipeName, "agent.get", { target: paneId }, 10_000);
				const st = pick(g, ["agent", "agent_status"]);
				if (st !== undefined) exitStatuses.add(st);
			} catch {
				/* keep polling */
			}
		}
		console.log(`[t+${ms()}ms] statuses agent.get reported after ctrl+d: {${[...exitStatuses].join(", ")}} (pane stays ${cliPaneStatus(paneId)}; exit push seen: ${pushes.filter((p) => p.event.includes("exit") || p.event.includes("closed")).map((p) => p.event).join(",") || "NONE before close"})`);
		const statusPushes = pushes.filter((p) => p.paneId === paneId && (p.event.includes("agent_status") || p.event.includes("exited")));
		const lastStatus = statusPushes.length > 0 ? statusPushes[statusPushes.length - 1] : undefined;
		const lagFromExit = notFoundAt >= 0 ? notFoundAt - exitAt : -1;
		const lagFromStatus = notFoundAt >= 0 && lastStatus ? notFoundAt - lastStatus.t : -1;
		const firstWorking = pushes.find((p) => p.paneId === paneId && p.status === "working");
		const firstIdleAfter = pushes.find((p) => p.paneId === paneId && p.status === "idle" && p.t > submitAt);
		console.log(`  enter sent → first "working" push      : ${firstWorking ? firstWorking.t - submitAt : -1} ms${firstWorking ? ` (push @t+${firstWorking.t}ms)` : " (NEVER — herdr does not see pi's working state)"}\n  enter sent → first "idle" push after   : ${firstIdleAfter ? firstIdleAfter.t - submitAt : -1} ms`);
		console.log(`  full push timeline:\n${pushes.map((p) => `    @t+${p.t}ms  ${p.event}${p.status ? " status=" + p.status : ""}  pane=${p.paneId}`).join("\n") || "    (none)"}`);

		// 7. one-shot pane.close (tears the tab down).
		const closeRes = await call(pipeName, "pane.close", { pane_id: paneId });
		console.log(`[t+${ms()}ms] pane.close → ${JSON.stringify(closeRes).slice(0, 100)}`);
		await sleep(500);

		console.log(`\n----- SUMMARY -----\n  pushes received on the subscription connection: ${pushes.length}`);
		const kinds = new Map<string, number>();
		for (const p of pushes) kinds.set(p.event, (kinds.get(p.event) ?? 0) + 1);
		console.log(`  event kinds: ${[...kinds.entries()].map(([k, n]) => `${k}×${n}`).join(", ") || "(none)"}`);
		console.log(`  push envelope shape: {event:"<underscored>", data:{…}} — subscription type is dotted, push event is underscored`);
	} finally {
		if (paneId) {
			try {
				await call(pipeName, "pane.close", { pane_id: paneId }, 5_000);
			} catch {
				// already closed
			}
		}
		try {
			sub?.destroy();
		} catch {
			// best effort
		}
	}
}

await main().catch((err: unknown) => {
	console.error(`probe failed: ${err instanceof Error ? err.message : String(err)}`);
	process.exit(1);
});