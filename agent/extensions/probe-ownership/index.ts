/**
 * Throwaway ownership/load-order probe — plan Task 1 of
 * docs/superpowers/plans/2026-12-12-pi-remote.md. Deleted by Task 15.
 *
 * Two measurements, both consumed by Tasks 7, 9, 11, and 12 (results live in
 * docs/superpowers/notes/2026-12-12-remote-ownership-probe.md):
 *
 * 1. Load order — at import, append `"<seq>\t<import.meta.url>"` to
 *    /tmp/pi-probe-order.log, create-truncating it when
 *    PI_PROBE_SEQ_RESET=1. The top-level append IS the measurement (import
 *    time is the load order), the one exception to "no real work at module
 *    top level"; it appends one line to /tmp and touches nothing else. Every
 *    pi process loads this file, armed or not, so the log records every
 *    import machine-wide; concurrent appends may share a seq, which is
 *    acceptable for a throwaway.
 *
 * 2. Live winners — arming via PI_PROBE_ARMED registers sentinel tools
 *    (description `probe-ownership:v1`, empty parameters) for the contested
 *    names; at `session_start` the probe writes /tmp/pi-probe-tools.json:
 *    one row per tool from `pi.getAllTools()` with the winner's
 *    `sourceInfo.path` and `origin`, whether the name is in the active tool
 *    set, and whether the winner carries the sentinel (the description+path
 *    channel later ownership checks read).
 *
 * Arming is opt-in because measuring is destructive: on 2026-12-12, under
 * BOTH runtimes, registering a name an npm package owns made pi exit(1) —
 * the package was refused ("Tool X conflicts with ..."), and any extension
 * load error is fatal before session_start (pi's main.js exits 1 on runtime
 * errors). Built-in names are the exception: built-in extensions are
 * replaceable, so a local registration silently wins them. An always-on
 * probe would therefore break every pi launch machine-wide until Task 15,
 * so the default (unset) arms nothing and only appends the order line.
 *
 *   PI_PROBE_ARMED=all           register all 12 contested names (reproduces
 *                                the fatal package conflicts; pi exits 1)
 *   PI_PROBE_ARMED=skip-package  register the contested names minus the
 *                                package-owned ones (pi boots; produces the
 *                                winners map)
 *
 * Every `pi`/`ctx` call is guarded per agent/extensions/AGENTS.md:
 * `getActiveTools`/`setActiveTools` are not on every event's API, so the
 * probe typeofs both receivers, uses whichever works, and records in the
 * JSON which receiver answered.
 */

import { appendFileSync, existsSync, readFileSync, writeFileSync } from "node:fs";
import type { ExtensionAPI, ToolInfo } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";

const ORDER_LOG = "/tmp/pi-probe-order.log";
const TOOLS_JSON = "/tmp/pi-probe-tools.json";
const SENTINEL = "probe-ownership:v1";

/** The contested names: routed tools plus the search names Tasks 9/11/12 re-home. */
const CONTESTED_NAMES = [
	"read",
	"write",
	"edit",
	"bash",
	"grep",
	"find",
	"ls",
	"ffgrep",
	"fffind",
	"fff-multi-grep",
	"multi_grep",
	"undo_last_edit",
] as const;

/**
 * Names an npm package owned at measurement time (2026-12-12, both runtimes):
 * pi-better-edit → read/edit/undo_last_edit; opensec-pi-fff (Pi-Bolt) and
 * @ff-labs/pi-fff (bun) → ffgrep/fffind. A local registration of any of these
 * is fatal to pi startup, so the skip-package arm leaves them to their owners.
 */
const PACKAGE_OWNED_NAMES = new Set<string>(["read", "edit", "undo_last_edit", "ffgrep", "fffind"]);

const ARM_ALL = "all";
const ARM_SKIP_PACKAGE = "skip-package";

type ArmMode = typeof ARM_ALL | typeof ARM_SKIP_PACKAGE;

/** The arming mode: "all" or "skip-package" when PI_PROBE_ARMED says so, "off" otherwise. */
function armMode(): ArmMode | "off" {
	const raw = process.env.PI_PROBE_ARMED;
	if (raw === ARM_ALL) return ARM_ALL;
	if (raw === ARM_SKIP_PACKAGE) return ARM_SKIP_PACKAGE;
	return "off";
}


/**
 * Next sequence number for the load-order log: the number of lines already
 * in it, or 0 after a PI_PROBE_SEQ_RESET=1 truncate. Read at import, before
 * the append below.
 */
function nextSeq(): number {
	if (process.env.PI_PROBE_SEQ_RESET === "1") {
		writeFileSync(ORDER_LOG, "");
		return 0;
	}
	if (!existsSync(ORDER_LOG)) return 0;
	return readFileSync(ORDER_LOG, "utf8").split("\n").filter((line) => line !== "").length;
}

appendFileSync(ORDER_LOG, `${nextSeq()}\t${import.meta.url}\n`);

/** The tool-registry members the AGENTS.md warning says are not guaranteed. */
const REGISTRY_MEMBERS = ["getActiveTools", "getAllTools", "setActiveTools"] as const;

function memberTypes(receiver: unknown): Record<string, string> {
	const out: Record<string, string> = {};
	for (const member of REGISTRY_MEMBERS) {
		const value = (receiver as Record<string, unknown> | undefined)?.[member];
		out[member] = typeof value;
	}
	return out;
}

type ActiveToolsHolder = { getActiveTools?: () => string[] };

/**
 * The active tool set, from whichever receiver actually exposes
 * `getActiveTools` — `pi` in current hosts, an event's `ctx` on some older
 * ones — or an empty set with the receiver named "none" if neither does.
 */
function resolveActiveTools(
	pi: ExtensionAPI,
	ctx: unknown,
): { names: string[]; receiver: "pi" | "ctx" | "none" } {
	if (typeof pi.getActiveTools === "function") return { names: pi.getActiveTools(), receiver: "pi" };
	const fromCtx = ctx as ActiveToolsHolder;
	if (typeof fromCtx.getActiveTools === "function") return { names: fromCtx.getActiveTools(), receiver: "ctx" };
	return { names: [], receiver: "none" };
}

export default function (pi: ExtensionAPI) {
	const mode = armMode();
	if (mode !== "off") {
		for (const name of CONTESTED_NAMES) {
			if (mode === ARM_SKIP_PACKAGE && PACKAGE_OWNED_NAMES.has(name)) continue;
			pi.registerTool({
				name,
				label: `probe-ownership ${name}`,
				description: SENTINEL,
				parameters: Type.Object({}),
				async execute() {
					// Never invoked by the probe; a sentinel that somehow runs says so.
					return {
						content: [{ type: "text" as const, text: `${SENTINEL}: sentinel for "${name}", never invoked` }],
						details: undefined,
					};
				},
			});
		}
	}

	pi.on("session_start", async (event, ctx) => {
		if (mode === "off") return;
		const allTools: ToolInfo[] = typeof pi.getAllTools === "function" ? pi.getAllTools() : [];
		const { names: activeNames, receiver: activeReceiver } = resolveActiveTools(pi, ctx);
		const report = {
			capturedAt: new Date().toISOString(),
			armed: mode,
			reason: event.reason,
			activeToolsReceiver: activeReceiver,
			registryMembers: { pi: memberTypes(pi), ctx: memberTypes(ctx) },
			tools: allTools.map((tool) => ({
				name: tool.name,
				winner: tool.sourceInfo?.path ?? null,
				origin: tool.sourceInfo?.origin ?? null,
				active: activeNames.includes(tool.name),
				sentinel: typeof tool.description === "string" && tool.description.includes(SENTINEL),
			})),
		};
		writeFileSync(TOOLS_JSON, `${JSON.stringify(report, null, 2)}\n`);
	});
}