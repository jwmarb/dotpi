#!/usr/bin/env bun
/**
 * Task 0 fix round 1 — terminal revision monotonicity + raw socket envelope.
 * Measures:
 *   1. the RAW pane.read reply line (full {id, result:{…}} envelope) for the fixture;
 *   2. revision before output, after a no-output re-read (boundary), and after real output;
 *   3. the revision carried inside the pane.output_matched push snapshot;
 *   4. try/finally cleanup actually running (tab closed, temp cwd removed).
 * Everything lives in one disposable tab, closed in finally.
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
		sock.on("connect", () => sock.write(JSON.stringify({ id: `t0fix-${method}`, method, params }) + "\n"));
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

const readRevision = (frame: Frame): number | undefined => {
	const result = frame.json?.result as Record<string, unknown> | undefined;
	const read = result?.read as Record<string, unknown> | undefined;
	return typeof read?.revision === "number" ? read.revision : undefined;
};

async function main(): Promise<void> {
	const out: Record<string, unknown> = {};
	const tmpCwd = fs.mkdtempSync(path.join(os.tmpdir(), "pi-web-t0fix-"));
	let tabId = "";
	let sub: net.Socket | null = null;
	try {
		const tabReply = await oneShot("tab.create", { focus: false, label: "pi-web-t0fix", cwd: tmpCwd });
		const tab = tabReply.json?.result as Record<string, unknown> | undefined;
		tabId = String((tab?.tab as Record<string, unknown> | undefined)?.tab_id ?? "");
		const paneId = String((tab?.root_pane as Record<string, unknown> | undefined)?.pane_id ?? "");
		out.tabCreate = { raw: tabReply.raw, paneId };
		if (!paneId) throw new Error(`no root pane: ${tabReply.raw}`);
		await sleep(1500); // let the shell start

		// 1. raw envelope + revision before any output
		const r0 = await oneShot("pane.read", { pane_id: paneId, source: "recent" });
		out.rawReplyRecent = r0.raw;
		out.rev0 = readRevision(r0);

		// 2. boundary: second read with NO output in between — revision must not move
		const r1 = await oneShot("pane.read", { pane_id: paneId, source: "recent" });
		out.rev1 = readRevision(r1);
		out.stableWithNoOutput = out.rev1 === out.rev0;

		// 3. subscribe, then produce real output
		const MARKER = `T0FIX${Date.now() % 100000}`;
		sub = net.connect(pipeName);
		const pushes: Array<{ raw: string; json: Record<string, unknown> | null }> = [];
		let subBuf = "";
		await new Promise<void>((resolve, reject) => {
			const timer = setTimeout(() => reject(new Error("subscribe timeout")), 8_000);
			sub!.on("connect", () => sub!.write(JSON.stringify({
				id: "t0fix-sub", method: "events.subscribe",
				params: { subscriptions: [{ type: "pane.output_matched", pane_id: paneId, source: "recent", match: { type: "substring", value: MARKER } }] },
			}) + "\n"));
			sub!.on("data", (chunk: Buffer) => {
				subBuf += chunk.toString("utf8");
				let nl: number;
				while ((nl = subBuf.indexOf("\n")) >= 0) {
					const raw = subBuf.slice(0, nl); subBuf = subBuf.slice(nl + 1);
					try {
						const f = JSON.parse(raw) as Record<string, unknown>;
						if (f.event) pushes.push({ raw, json: f });
						else { clearTimeout(timer); try { resolve(); } catch { /* */ } } // subscription ack
					} catch { /* partial */ }
				}
			});
			sub!.on("error", reject);
		});
		await sleep(500);

		await oneShot("pane.send_text", { pane_id: paneId, text: `echo ${MARKER}` });
		await oneShot("pane.send_keys", { pane_id: paneId, keys: ["enter"] });
		// wait for the push (up to 8 s)
		const deadline = Date.now() + 8_000;
		while (pushes.length === 0 && Date.now() < deadline) await sleep(200);
		out.pushRaw = pushes[0]?.raw ?? null;
		const pushRead = ((pushes[0]?.json?.data as Record<string, unknown> | undefined)?.read) as Record<string, unknown> | undefined;
		out.pushRevision = typeof pushRead?.revision === "number" ? pushRead.revision : undefined;
		out.pushCount = pushes.length;

		// 4. revision after output
		const r2 = await oneShot("pane.read", { pane_id: paneId, source: "recent" });
		out.rev2 = readRevision(r2);
		out.monotonicAfterOutput = (out.rev2 as number) > (out.rev0 as number);
		out.revisionGrewBy = (out.rev2 as number) - (out.rev0 as number);
		const r3 = await oneShot("pane.read", { pane_id: paneId, source: "visible" });
		out.revVisibleAfter = readRevision(r3);

		out.verdict = {
			revisionMovedWithNoOutput: !(out.stableWithNoOutput as boolean),
			revisionGrewAfterOutput: out.monotonicAfterOutput,
			pushCarriedRevision: out.pushRevision,
		};
	} finally {
		// cleanup — verified, not claimed
		if (sub) { try { sub.destroy(); } catch { /* already gone */ } }
		let tabClosed = false;
		if (tabId) {
			try {
				const close = await oneShot("tab.close", { tab_id: tabId });
				// A resolved frame is NOT proof — oneShot resolves parsed error frames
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

	fs.writeFileSync(path.join(process.cwd(), ".spike-t0", "terminal-revision-out.json"), JSON.stringify(out, null, 2));
	console.log(JSON.stringify(out, null, 2));
}

main().catch((err) => { console.error("SPIKE FAILED:", err); process.exit(1); });