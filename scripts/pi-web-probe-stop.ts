#!/usr/bin/env bun
/**
 * pi-web spike 5 — D5 stop-pipeline pacing, measured on real pi panes.
 *
 *     bun scripts/pi-web-probe-stop.ts [--trials N] [--arm a|b|all]
 *
 * D5's stop pipeline is `Esc` → wait idle → `ctrl+d` → wait for the agent to
 * disappear → `ctrl+c ctrl+c` fallback → confirm-gated `pane.close`. The design
 * flags two things the builder MUST measure before step 18 encodes `stopPlan()`:
 *
 *   (a) does ONE call `herdr agent send-keys <pane> ctrl+c ctrl+c` land inside
 *       pi's 500 ms double-tap window? (one call is the design's own pacing
 *       argument; if the two keys straddle the window, the arm is dead)
 *   (b) does `ctrl+d` reach pi cleanly on an EMPTY editor (app.exit runs
 *       session_shutdown), and how long until herdr reports the agent gone?
 *
 * Each arm prints a go/no-go with a trial count. The pane is reused: after an
 * exit the shell returns, so a fresh agent is started in the same pane.
 *
 * SAFETY: creates its own tab, labelled pi-web-stop, and closes it in `finally`.
 * Nothing outside that tab is touched. Progress is printed per trial so a long
 * run is observable, and every trial is counted in the final table.
 */

import { execFileSync } from "node:child_process";
import net from "node:net";

const TRIALS = Number(process.argv.find((a) => a.startsWith("--trials="))?.split("=")[1] ?? 20);
const ARM = process.argv.find((a) => a.startsWith("--arm="))?.split("=")[1] ?? "all";

const pipeName = `\\\\.\\pipe\\${process.env.HERDR_SOCKET_PATH ?? ""}`;
const T0 = Date.now();
const ms = () => Date.now() - T0;

const sleep = (msWait: number): Promise<void> => new Promise((r) => setTimeout(r, msWait));

function cli(args: string[], timeoutMs = 30_000): string {
	try {
		return execFileSync("herdr", args, { encoding: "utf8", timeout: timeoutMs });
	} catch (e) {
		return (e as { stdout?: string }).stdout ?? "";
	}
}

/** One-shot socket RPC — herdr closes the connection after the reply (§3). */
function call(method: string, params: Record<string, unknown>, timeoutMs = 25_000): Promise<Record<string, unknown>> {
	return new Promise((resolve, reject) => {
		const sock = net.connect(pipeName);
		let buf = "";
		const timer = setTimeout(() => {
			sock.destroy();
			reject(new Error(`${method} TIMEOUT`));
		}, timeoutMs);
		sock.once("error", (e) => {
			clearTimeout(timer);
			reject(e);
		});
		sock.on("data", (chunk: Buffer) => {
			buf += chunk.toString("utf8");
			const nl = buf.indexOf("\n");
			if (nl < 0) return;
			clearTimeout(timer);
			sock.destroy();
			try {
				const parsed = JSON.parse(buf.slice(0, nl)) as { result?: Record<string, unknown>; error?: { code?: string } };
				if (parsed.error) reject(new Error(`${method}: ${parsed.error.code}`));
				else resolve(parsed.result ?? {});
			} catch (e) {
				reject(e as Error);
			}
		});
		sock.once("connect", () => sock.write(JSON.stringify({ id: "st-1", method, params }) + "\n"));
	});
}

async function status(pane: string): Promise<string> {
	try {
		const res = await call("agent.get", { target: pane }, 10_000);
		return String((res.agent as Record<string, unknown> | undefined)?.agent_status ?? "?");
	} catch {
		return "not_found";
	}
}

async function waitStatus(pane: string, want: string[], timeoutMs: number): Promise<{ ok: boolean; ms: number }> {
	const started = Date.now();
	for (let i = 0; i < timeoutMs / 200; i++) {
		const s = await status(pane);
		if (want.includes(s)) return { ok: true, ms: Date.now() - started };
		await sleep(200);
	}
	return { ok: false, ms: Date.now() - started };
}

/** Start a fresh pi agent in `pane` and wait for it to be interactive-ready. */
async function startPi(pane: string, name: string): Promise<boolean> {
	cli(["agent", "start", name, "--kind", "pi", "--pane", pane, "--timeout", "60000", "--", "--approve"], 75_000);
	const r = await waitStatus(pane, ["idle", "working", "done"], 45_000);
	return r.ok;
}

/** Drive pi to `working` with the measured prompt recipe (§7 of the protocol doc). */
async function driveToWorking(pane: string, text: string): Promise<boolean> {
	await call("pane.send_text", { pane_id: pane, text });
	await sleep(8_000);
	for (let i = 0; i < 4; i++) {
		cli(["agent", "send-keys", pane, "enter"]);
		await sleep(2_000);
		const r = await waitStatus(pane, ["working"], 4_000);
		if (r.ok) return true;
	}
	return (await status(pane)) === "working";
}

interface TrialResult {
	trial: number;
	sent: string;
	ok: boolean;
	latencyMs: number;
	note: string;
}

/**
 * Arm (a): does ONE call `herdr agent send-keys <pane> ctrl+c ctrl+c` land inside
 * pi's 500 ms double-tap window?
 *
 * D5's fallback is an EXIT arm, not an interrupt: "fallback `herdr agent send-keys
 * <pane> ctrl+c ctrl+c` (one call, so the 500 ms double-tap window is plausible;
 * only fires if the editor is empty)". The pass condition is therefore *pi exited*
 * — an exit, not merely an interrupted turn. (First run measured the wrong thing:
 * it waited for idle/done and read the exit as "interrupted", then found no agent
 * on the next trial. Corrected here.)
 *
 * D5's precondition is an EMPTY editor, so the measured state is idle pi.
 */
async function armA(pane: string, trials: number): Promise<TrialResult[]> {
	const results: TrialResult[] = [];
	for (let t = 1; t <= trials; t++) {
		if ((await status(pane)) === "not_found") {
			if (!(await startPi(pane, `piwebstpa${t.toString(16).padStart(4, "0")}`))) {
				results.push({ trial: t, sent: "ctrl+c ctrl+c", ok: false, latencyMs: -1, note: "skipped: pi did not start" });
				console.log(`  (a) trial ${t}/${trials}: SKIP (start failed)`);
				continue;
			}
		}
		// D5: "only fires if the editor is empty" — make that true before sending.
		await waitStatus(pane, ["idle"], 10_000);
		const sentAt = Date.now();
		cli(["agent", "send-keys", pane, "ctrl+c", "ctrl+c"]);
		let goneMs = -1;
		for (let i = 0; i < 50; i++) {
			if ((await status(pane)) === "not_found") {
				goneMs = Date.now() - sentAt;
				break;
			}
			await sleep(200);
		}
		const still = await status(pane);
		results.push({ trial: t, sent: "ctrl+c ctrl+c", ok: goneMs >= 0, latencyMs: goneMs, note: goneMs >= 0 ? "pi exited — double-tap landed in one call" : `still alive (${still}) after 10 s` });
		console.log(`  (a) trial ${t}/${trials}: ${goneMs >= 0 ? `EXITED in ${goneMs}ms` : `NO EXIT (still ${still})`}`);
		await sleep(800);
	}
	return results;
}

/** Arm (b): `ctrl+d` on an empty editor must exit pi, and herdr must notice. */
async function armB(pane: string, trials: number): Promise<TrialResult[]> {
	const results: TrialResult[] = [];
	for (let t = 1; t <= trials; t++) {
		if (t > 1 || (await status(pane)) === "not_found") {
			if (!(await startPi(pane, `piwebstp${t.toString(16).padStart(4, "0")}`))) {
				results.push({ trial: t, sent: "ctrl+d", ok: false, latencyMs: -1, note: "skipped: pi did not start" });
				console.log(`  (b) trial ${t}/${trials}: SKIP (start failed)`);
				continue;
			}
		}
		const sentAt = Date.now();
		cli(["agent", "send-keys", pane, "ctrl+d"]);
		// The measured signal is the agent target disappearing; `unknown` precedes it.
		let goneMs = -1;
		for (let i = 0; i < 100; i++) {
			if ((await status(pane)) === "not_found") {
				goneMs = Date.now() - sentAt;
				break;
			}
			await sleep(200);
		}
		results.push({ trial: t, sent: "ctrl+d", ok: goneMs >= 0, latencyMs: goneMs, note: goneMs >= 0 ? "agent_not_found reached" : "agent still present after 20 s" });
		console.log(`  (b) trial ${t}/${trials}: ${goneMs >= 0 ? "EXITED" : "STILL ALIVE"}; ctrl+d → agent_not_found ${goneMs}ms`);
		await sleep(1_000);
	}
	return results;
}

/**
 * Per-arm go/no-go. The denominator is every trial that RAN (a `NO EXIT` is a
 * measured failure, not a missing sample — the first version filtered on
 * `latencyMs >= 0` and turned arm (a)'s 10/20 into a bogus "10/20 = GO").
 */
function summarize(label: string, results: TrialResult[]): void {
	const ran = results.filter((r) => !r.note.startsWith("skipped"));
	const ok = ran.filter((r) => r.ok);
	const lats = ok.map((r) => r.latencyMs).sort((a, b) => a - b);
	const pct = ran.length === 0 ? 0 : Math.round((100 * ok.length) / ran.length);
	console.log(
		`\n===== ${label} =====\n  trials ran: ${ran.length}   success: ${ok.length} (${pct}%)\n` +
			`  latency ms (successes only): min ${lats[0] ?? "-"}  median ${lats[Math.floor(lats.length / 2)] ?? "-"}  max ${lats[lats.length - 1] ?? "-"}\n` +
			`  VERDICT: ${ran.length > 0 && pct >= 90 ? "GO" : ran.length === 0 ? "NO DATA" : `NO-GO at ${pct}% — use the documented fallback (Esc → idle → pane.close)`}`,
	);
}

async function main(): Promise<void> {
	if (!process.env.HERDR_SOCKET_PATH) throw new Error("HERDR_SOCKET_PATH is not set — run this from a herdr pane");
	let tabId = "";
	let paneId = "";
	try {
		const created = await call("tab.create", {
			workspace_id: process.env.HERDR_WORKSPACE_ID,
			label: "pi-web-stop",
			focus: false,
			cwd: process.env.TEMP ?? "C:\\Users\\diept\\AppData\\Local\\Temp",
		});
		tabId = String((created.tab as Record<string, unknown>).tab_id);
		paneId = String((created.root_pane as Record<string, unknown>).pane_id);
		console.log(`spike tab ${tabId} pane ${paneId} (cwd=temp, so nothing here touches the repo)`);

		if (!(await startPi(paneId, "piwebstp0000"))) throw new Error("pi never became interactive-ready in the spike pane");
		console.log(`pi ready @t+${ms()}ms — ${TRIALS} trials per arm\n`);

		if (ARM === "all" || ARM === "b") summarize("ARM (b) ctrl+d on an empty editor → app.exit", await armB(paneId, TRIALS));
		if (ARM === "all" || ARM === "a") {
			summarize("ARM (a) one `ctrl+c ctrl+c` call exits pi (double-tap inside the 500 ms window)", await armA(paneId, TRIALS));
		}
	} finally {
		if (tabId) cli(["tab", "close", tabId]);
		console.log(`\ncleanup: ${tabId} closed; total ${Math.round(ms() / 1000)}s`);
	}
}

await main();
