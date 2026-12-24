#!/usr/bin/env bun
/**
 * Task 0 fix round 1 — what does `revision` actually track?
 * Boundary probes: (a) 30 lines of output, (b) input-only (send_text, no enter),
 * (c) pane.read revision vs the snapshot pane record's revision vs tab.create's.
 */
import net from "node:net";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const sleep = (n: number): Promise<void> => new Promise((r) => setTimeout(r, n));
const pipeName = `\\\\.\\pipe\\${path.join(process.env.APPDATA ?? "", "herdr", "herdr.sock")}`;

function oneShot(method: string, params: Record<string, unknown>, timeoutMs = 15_000): Promise<Record<string, unknown> | null> {
	return new Promise((resolve, reject) => {
		const sock = net.connect(pipeName);
		let buf = "";
		const timer = setTimeout(() => { try { sock.destroy(); } catch { /* */ } reject(new Error(`TIMEOUT ${method}`)); }, timeoutMs);
		sock.on("connect", () => sock.write(JSON.stringify({ id: `t0d-${method}`, method, params }) + "\n"));
		sock.on("data", (chunk: Buffer) => {
			buf += chunk.toString("utf8");
			const nl = buf.indexOf("\n");
			if (nl >= 0) {
				clearTimeout(timer);
				try { sock.destroy(); } catch { /* */ }
				try { resolve(JSON.parse(buf.slice(0, nl)) as Record<string, unknown>); } catch { resolve(null); }
			}
		});
		sock.on("error", (err) => { clearTimeout(timer); reject(err); });
	});
}

const rev = (frame: Record<string, unknown> | null): number | undefined => {
	const read = ((frame?.result as Record<string, unknown> | undefined)?.read) as Record<string, unknown> | undefined;
	return typeof read?.revision === "number" ? read.revision : undefined;
};

async function main(): Promise<void> {
	const out: Record<string, unknown> = {};
	const tmpCwd = fs.mkdtempSync(path.join(os.tmpdir(), "pi-web-t0d-"));
	let tabId = "";
	try {
		const tab = await oneShot("tab.create", { focus: false, label: "pi-web-t0d", cwd: tmpCwd });
		const res = tab?.result as Record<string, unknown> | undefined;
		tabId = String((res?.tab as Record<string, unknown> | undefined)?.tab_id ?? "");
		const paneId = String((res?.root_pane as Record<string, unknown> | undefined)?.pane_id ?? "");
		out.tabCreateRevision = (res?.root_pane as Record<string, unknown> | undefined)?.revision;
		if (!paneId) throw new Error(`no root pane: ${JSON.stringify(tab)}`);
		await sleep(1500);

		out.revBefore = rev(await oneShot("pane.read", { pane_id: paneId, source: "recent" }));

		// (b) input only — send_text without enter
		await oneShot("pane.send_text", { pane_id: paneId, text: "echo INPUT-ONLY-PROBE" });
		await sleep(800);
		out.revAfterInputOnly = rev(await oneShot("pane.read", { pane_id: paneId, source: "recent" }));

		// (a) 30 lines of output
		await oneShot("pane.send_keys", { pane_id: paneId, keys: ["enter"] });
		await sleep(500);
		for (let i = 0; i < 30; i++) {
			await oneShot("pane.send_text", { pane_id: paneId, text: `echo LINE${i}` });
			await oneShot("pane.send_keys", { pane_id: paneId, keys: ["enter"] });
		}
		await sleep(1500);
		out.revAfter30Lines = rev(await oneShot("pane.read", { pane_id: paneId, source: "recent" }));
		out.textTail = (((await oneShot("pane.read", { pane_id: paneId, source: "recent" }))?.result as Record<string, unknown> | undefined)?.read as Record<string, unknown> | undefined)?.text?.toString().slice(-120);

		// (c) snapshot pane record revision for the same pane
		const snap = await oneShot("session.snapshot", {});
		const panes = ((snap?.result as Record<string, unknown> | undefined)?.snapshot as Record<string, unknown> | undefined)?.panes as Array<Record<string, unknown>> | undefined;
		const mine = panes?.find((p) => p.pane_id === paneId);
		out.snapshotPaneRevision = mine?.revision;
		out.snapshotPaneKeys = mine ? Object.keys(mine) : null;

		// one more read after everything — does it move on a later read?
		out.revFinal = rev(await oneShot("pane.read", { pane_id: paneId, source: "recent" }));
	} finally {
		if (tabId) { try { await oneShot("tab.close", { tab_id: tabId }); out.tabClosed = true; } catch { out.tabClosed = false; } }
		fs.rmSync(tmpCwd, { recursive: true, force: true });
		out.tmpRemoved = !fs.existsSync(tmpCwd);
	}
	console.log(JSON.stringify(out, null, 2));
}

main().catch((err) => { console.error("SPIKE FAILED:", err); process.exit(1); });