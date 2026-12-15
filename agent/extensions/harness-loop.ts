/**
 * harness-loop extension — the `/harness-loop` command: the meta-harness
 * loop's orchestrator-only in-session driver.
 *
 * `agent/extensions/harness-loop.ts` is a top-level extension, so its tests
 * live in `lib/harness-loop.test.ts` (house pattern: the test imports the
 * top-level file directly — see `changed-files.test.ts`). Registered only in
 * the orchestrator: it bails on `PI_SUBAGENT_RUN_ID` (the inverse of
 * `todo.ts`, which registers only in children) — the loop's budget is a
 * session-level one (proposer children, replays, the judge), and a child
 * neither needs nor should spend it again.
 *
 * `/harness-loop <verb>` maps the argument through the CLI driver's
 * `parseCliArgs` — the arg splits on whitespace into argv, an empty arg is
 * the CLI's bare `status` — and notifies the driver's text (`run | status |
 * rollback <id> | audit | fixtures`; {@link runCli}, `scripts/harness-loop.ts`,
 * is the default driver). A bad invocation notifies the CLI's usage line in
 * the command's own form; a driver rejection notifies `harness-loop:
 * <message>` plus the loop-state location — never a throw out of the command.
 */
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";

import { parseCliArgs, runCli, type CliOptions } from "../../scripts/harness-loop.js";
import { loopPaths } from "./lib/harness-loop.js";
import { agentDir } from "./lib/layout.js";

/** The ctx slice the handler reads: the notify channel. */
export interface HarnessLoopContext {
	ui: { notify: (message: string, type?: "info" | "warning" | "error") => void };
}

/** The driver seam: {@link runCli}, the handler's default; the test injects a fake through it. */
export type CliDriver = (options: CliOptions) => Promise<string>;

/**
 * The handler's body, extracted for the test: validate the argument through
 * the CLI parser — the arg splits on whitespace into argv — and notify the
 * driver's text. A parse failure notifies the usage line in the command's
 * own form (the driver's is CLI-form); a driver rejection notifies
 * `harness-loop: <message>` with the loop-state location, where the user
 * inspects after a failure. The ctx and the run are the seams; everything
 * else is the driver's.
 *
 * @param arg — the command's argument: "" for `status`, else the verbs and flags.
 * @param ctx — the notify channel.
 * @param run — the driver; {@link runCli} by default.
 */
export async function runHarnessLoop(arg: string, ctx: HarnessLoopContext, run: CliDriver = runCli): Promise<void> {
	const argv = arg.trim() === "" ? [] : arg.trim().split(/\s+/);
	const parsed = parseCliArgs(argv);
	if (typeof parsed === "string") {
		// The driver's usage line is CLI-form ("bun scripts/harness-loop.ts …"):
		// the notification reads in the command's own form.
		ctx.ui.notify(parsed.replace(/^usage: bun scripts\/harness-loop\.ts/, "usage: /harness-loop"), "warning");
		return;
	}
	try {
		// The driver's log lines are the run's progress: inside the session they
		// belong on the notify channel, not on raw stdout.
		ctx.ui.notify(await run({ ...parsed, log: (line) => ctx.ui.notify(line) }));
	} catch (error) {
		const message = error instanceof Error ? error.message : String(error);
		ctx.ui.notify(`harness-loop: ${message} — loop state: ${loopPaths(agentDir()).root}`, "error");
	}
}

export default function (pi: ExtensionAPI) {
	// The loop's budget is the session's; a child neither spends it nor
	// should see its ledger (the inverse of todo.ts's guard).
	if (process.env.PI_SUBAGENT_RUN_ID) return;

	pi.registerCommand("harness-loop", {
		description: "Evolve the harness: run | status | rollback <id> | audit | fixtures (orchestrator only)",
		handler: async (args, ctx) => {
			await runHarnessLoop(args.trim(), ctx);
		},
	});
}