#!/usr/bin/env bun
/**
 * Task 0 fix round 2 — dedicated direct-TUI input/event probe.
 *
 * The owner asked for more direct-TUI investigation: does direct human input
 * (keystrokes arriving at the pane outside the web UI) produce ANY usable
 * event or lease signal the daemon can see?
 *
 * Method: disposable tab; subscribe to ALL THREE subscribable event kinds
 * (pane.output_matched with a match pattern broad enough to catch echo,
 * pane.agent_status_changed, pane.scroll_changed); then deliver input the
 * way a human's keystrokes would arrive at the pane — pane.send_text (no
 * Enter, the staging path) and pane.send_keys — and record every push.
 * pane.read before/after proves the input landed in the pane.
 *
 * LIMITATION (preserved, not resolved here): the input was RPC-STAGED
 * (pane.send_text / pane.send_keys over the socket), not a physical keyboard
 * press — this probe therefore proves what staged RPC input does at the wire,
 * not physical-keyboard behaviour. The owner's browser-only policy stands:
 * only an explicit browser terminal input path refreshes the lease; output
 * echo is never human activity.
 *
 * Also records the production call-site facts for observeTerminalActivity
 * (the human-lease refresh): the grep matches are the definition
 * (queue.ts:117,205), a doc comment (queue.ts:27), test callers
 * (queue.test.ts:176,184,186,201), and spike-probe comments — no production
 * caller outside tests; the runner prints the grep, this probe measures the
 * WIRE side only.
 */
import net from "node:net";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const sleep = (n: number): Promise<void> => new Promise((r) => setTimeout(r, n));
const pipeName = process.env.HERDR_SOCKET_PATH
	? `\\\\.\\pipe\\${process.env.HERDR_SOCKET_PATH}`
	: `\\\\.\\pipe\\${path.join(process.env.APPDATA ?? "", "herdr", "herdr.sock")}`;

type Frame = { raw: string; json: Record<string, unknown> | null };

function oneShot(method: string, params: Record<string, unknown>, timeoutMs = 15_000): Promise<Frame> {
	return new Promise((resolve, reject) => {
		const sock = net.connect(pipeName);
		let buf = "";
		let settled = false;
		const finish = (fn: () => void): void => {
			if (settled) return;
			settled = true;
			clearTimeout(timer);
			fn();
			try { sock.destroy(); } catch { /* best effort */ }
		};
		const timer = setTimeout(() => finish(() => reject(new Error(`TIMEOUT ${method}`))), timeoutMs);
		sock.on("connect", () => sock.write(JSON.stringify({ id: `t0tui-${method}`, method, params }) + "\n"));
		sock.on("data", (chunk: Buffer) => {
			buf += chunk.toString("utf8");
			const nl = buf.indexOf("\n");
			if (nl >= 0) {
				const raw = buf.slice(0, nl);
				let json: Record<string, unknown> | null = null;
				try { json = JSON.parse(raw); } catch { json = null; }
				finish(() => resolve({ raw, json }));
			}
		});
		sock.on("error", (err: NodeJS.ErrnoException) => finish(() => reject(err)));
	});
}

async function main(): Promise<void> {
	const out: Record<string, unknown> = {};
	const tmpCwd = fs.mkdtempSync(path.join(os.tmpdir(), "pi-web-t0tui-"));
	let tabId = "";
	let sub: net.Socket | null = null;
	try {
		const tabReply = await oneShot("tab.create", { focus: false, label: "pi-web-t0tui", cwd: tmpCwd });
		const tab = tabReply.json?.result as Record<string, unknown> | undefined;
		tabId = String((tab?.tab as Record<string, unknown> | undefined)?.tab_id ?? "");
		const paneId = String((tab?.root_pane as Record<string, unknown> | undefined)?.pane_id ?? "");
		out.tabCreate = { tabId, paneId };
		if (!paneId) throw new Error(`no root pane: ${tabReply.raw}`);
		await sleep(1500); // let the shell start

		// subscribe to ALL THREE subscribable event kinds for this pane
		sub = net.connect(pipeName);
		const pushes: Array<{ raw: string; json: Record<string, unknown> | null }> = [];
		let subBuf = "";
		await new Promise<void>((resolve, reject) => {
			const timer = setTimeout(() => reject(new Error("subscribe timeout")), 8_000);
			sub!.on("connect", () => sub!.write(JSON.stringify({
				id: "t0tui-sub", method: "events.subscribe",
				params: { subscriptions: [
					{ type: "pane.output_matched", pane_id: paneId, source: "recent", match: { type: "substring", value: "T0TUI" } },
					{ type: "pane.agent_status_changed", pane_id: paneId },
					{ type: "pane.scroll_changed", pane_id: paneId },
				] },
			}) + "\n"));
			sub!.on("data", (chunk: Buffer) => {
				subBuf += chunk.toString("utf8");
				let nl: number;
				while ((nl = subBuf.indexOf("\n")) >= 0) {
					const raw = subBuf.slice(0, nl); subBuf = subBuf.slice(nl + 1);
					try {
						const f = JSON.parse(raw) as Record<string, unknown>;
						if (f.event) pushes.push({ raw, json: f });
						else { clearTimeout(timer); resolve(); } // subscription ack
					} catch { /* partial */ }
				}
			});
			sub!.on("error", reject);
		});
		await sleep(500);

		const before = await oneShot("pane.read", { pane_id: paneId, source: "recent_unwrapped" });
		const beforeText = ((before.json?.result as Record<string, unknown> | undefined)?.read as Record<string, unknown> | undefined)?.text;

		// direct input: staged text (no Enter) — what a human typing looks like at the pane
		await oneShot("pane.send_text", { pane_id: paneId, text: "echo T0TUI-INPUT" });
		await sleep(1000);
		const afterStaged = await oneShot("pane.read", { pane_id: paneId, source: "recent_unwrapped" });
		const stagedText = ((afterStaged.json?.result as Record<string, unknown> | undefined)?.read as Record<string, unknown> | undefined)?.text;
		out.inputLandedInPane = { beforeLen: String(beforeText ?? "").length, afterLen: String(stagedText ?? "").length, stagedLinePresent: String(stagedText ?? "").includes("echo T0TUI-INPUT") };
		out.pushesAfterStagedInput = pushes.map((p) => p.json?.event);

		// Enter: the staged line executes, producing OUTPUT (not input)
		await oneShot("pane.send_keys", { pane_id: paneId, keys: ["enter"] });
		const deadline = Date.now() + 5_000;
		while (pushes.length === 0 && Date.now() < deadline) await sleep(200);
		await sleep(500);
		out.pushes = pushes.map((p) => ({ event: p.json?.event, matchedLine: (p.json?.data as Record<string, unknown> | undefined)?.matched_line ?? null }));
		out.pushKinds = [...new Set(pushes.map((p) => String(p.json?.event)))];

		// verdict: did any INPUT-ONLY window produce a push?
		out.verdict = {
			anyEventOnStagedInputAlone: (out.pushesAfterStagedInput as string[]).length > 0,
			eventsAfterEnter: out.pushKinds,
			inputEventKindExists: false, // schema: SubscriptionEventKind enum has no input variant
			inputEventKindExists: false, // schema: SubscriptionEventKind enum has no input variant
			leaseSignalExists: false,   // observeTerminalActivity has no production caller outside tests — grep matches are definition, doc comment, queue.test.ts callers, and spike comments (recorded in the report)
		};
	} finally {
		if (sub) { try { sub.destroy(); } catch { /* already gone */ } }
		let tabClosed = false;
		if (tabId) {
			try {
				const close = await oneShot("tab.close", { tab_id: tabId });
				// A resolved frame is NOT proof: oneShot resolves parsed error frames
				// too. Proof = the reply carries result.type "ok" and no error field
				// (the real close-reply shape, measured: {"id":…,"result":{"type":"ok"}}).
				const result = close.json?.result as Record<string, unknown> | undefined;
				tabClosed = close.json !== null && close.json.error === undefined && result?.type === "ok";
				out.cleanupCloseRaw = close.raw;
			} catch { tabClosed = false; }
		}
		fs.rmSync(tmpCwd, { recursive: true, force: true });
		out.cleanup = { tabClosed, tmpRemoved: !fs.existsSync(tmpCwd) };
	}

	console.log(JSON.stringify(out, null, 2));
}

main().catch(async (err) => { console.error("SPIKE FAILED:", err); process.exit(1); });