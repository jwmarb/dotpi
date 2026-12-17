#!/usr/bin/env bun
/**
 * pi-web step 11 — the live probe for `scripts/pi-web/` (endpoint + socket + CLI).
 *
 *     bun scripts/pi-web-probe-socket.ts
 *
 * Phase C's one light probe against the real herdr. **Read-only by design**:
 * it only runs `session.snapshot` (twice — pipe arm, CLI arm) and
 * `events.subscribe`. No agent is started, interrupted, prompted, or closed;
 * no pane is created; the only subscription targets are global lifecycle types
 * and *this* process's own pane (`HERDR_PANE_ID`, read-only status/scroll).
 * The Phase A rails (`--approve` launch → isolated tab → trust.json md5) exist
 * for invasive probes; this one has no invasive arm, so none is needed — and
 * none of the orchestrator's panes is touched.
 *
 * Arms (the plan step 11 verify list):
 *   (a) endpoint via `endpoint.ts` (env → lock → CLI), snapshot over the named
 *       pipe through `herdr-socket.ts` — proves connect + framing + id
 *       correlation against the live server;
 *   (b) push window: subscribe, print every push for ~6 s (best-effort
 *       display; push itself is already measured in `pi-web-probe-events.ts`,
 *       so zero events in a quiet window is informational, not a failure);
 *   (c) the SAME snapshot over the CLI verb arm with `HERDR_SOCKET_PATH`
 *       deleted — proves the fallback arm answers the same question.
 *
 * Standalone: `node:` builtins + this repo's modules only. Shebang ⇒ check.sh
 * parses it as a CLI entrypoint and never runs it.
 */
import { readFileSync } from "node:fs";

import { lockFilePath, resolveHerdrEndpoint } from "./pi-web/endpoint.js";
import { createHerdrSocket, defaultCliCall } from "./pi-web/herdr-socket.js";
import { snapshotFromReply } from "./pi-web/snapshot.js";

const PUSH_WINDOW_MS = 6_000;

function describeSnapshot(label: string, reply: Awaited<ReturnType<typeof defaultCliCall>>): string | null {
	const snap = snapshotFromReply(reply);
	if (!snap) {
		console.log(`${label}: FAILED — reply is not a snapshot: ${JSON.stringify(reply).slice(0, 200)}`);
		return null;
	}
	const parents = snap.panes.filter((p) => p.sessionPath?.toLowerCase().includes("agent/sessions/") || p.sessionPath?.toLowerCase().includes("agent\\sessions\\"));
	const lines = [
		`version=${snap.version} protocol=${snap.protocol} focus=${snap.focusedPaneId}`,
		`panes=${snap.panes.length} (pi-session panes=${parents.length})`,
		`pane_ids=${JSON.stringify(snap.panes.map((p) => p.paneId))}`,
	];
	console.log(`${label}: OK\n  ${lines.join("\n  ")}`);
	return snap.panes.map((p) => p.paneId).join(",");
}

async function main(): Promise<void> {
	let ok = true;

	// ---- (a) pipe arm: endpoint.ts → herdr-socket.ts → session.snapshot ----
	const endpoint = resolveHerdrEndpoint({
		env: process.env,
		lockFileText: (() => {
			const lock = lockFilePath(process.env);
			try {
				return lock ? readFileSync(lock, "utf8") : null;
			} catch {
				return null;
			}
		})(),
	});
	console.log(`endpoint: ${JSON.stringify(endpoint)}`);
	let pipePaneIds: string | null = null;
	const hs = createHerdrSocket(endpoint, { log: (m) => console.log(`  [socket] ${m}`) });
	if (endpoint.kind === "pipe") {
		pipePaneIds = describeSnapshot("(a) pipe  session.snapshot", await hs.call("session.snapshot"));
		if (!pipePaneIds) ok = false;

		// ---- (b) push window: global lifecycle + THIS pane, read-only ----
		const ownPane = process.env.HERDR_PANE_ID;
		const specs: { type: string; pane_id?: string }[] = [
			{ type: "pane.created" },
			{ type: "pane.closed" },
			{ type: "tab.created" },
		];
		if (ownPane) {
			specs.push({ type: "pane.agent_status_changed", pane_id: ownPane }, { type: "pane.scroll_changed", pane_id: ownPane });
		}
		const sub = hs.subscribe(specs);
		console.log(`\n(b) push window ${PUSH_WINDOW_MS}ms — accepted=${sub.accepted} rejected=${sub.rejected.length}`);
		for (const r of sub.rejected) console.log(`  rejected: ${r.spec.type}: ${r.reason}`);
		let pushes = 0;
		hs.onEvent((e) => {
			pushes++;
			const pane = typeof e.data.pane_id === "string" ? e.data.pane_id : "";
			console.log(`  push @${new Date().toISOString().slice(11, 23)} ${e.name}${pane ? ` ${pane}` : ""}`);
		});
		hs.start();
		await new Promise((resolve) => setTimeout(resolve, PUSH_WINDOW_MS));
		const st = hs.status();
		console.log(`  subscribed=${st.subscribed} pushes=${pushes} malformed=${st.malformedFrames} unknown_ids=${st.unknownIds}`);
		if (!st.subscribed) {
			console.log("  (b): subscription handshake did not complete — FAIL");
			ok = false;
		}
	} else {
		console.log("(a) pipe arm: endpoint is CLI-only (no HERDR_SOCKET_PATH, no valid lock file) — pipe arms skipped");
	}
	hs.close();

	// ---- (c) CLI verb arm, HERDR_SOCKET_PATH deleted: same snapshot --------
	delete process.env.HERDR_SOCKET_PATH;
	const cliReply = await defaultCliCall("session.snapshot", {});
	const cliPaneIds = describeSnapshot("\n(c) cli   `herdr api snapshot` (HERDR_SOCKET_PATH deleted)", cliReply);
	if (!cliPaneIds) ok = false;
	if (pipePaneIds && cliPaneIds && pipePaneIds !== cliPaneIds) {
		console.log("  WARN: pipe arm and CLI arm disagree on the pane set (a race with real activity is possible)");
	}

	console.log(`\n===== SUMMARY =====\n${ok ? "PASS" : "FAIL"} — arms above`);
	process.exit(ok ? 0 : 1);
}

await main();
