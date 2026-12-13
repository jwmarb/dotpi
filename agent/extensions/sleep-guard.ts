/**
 * Refuse a `sleep` in a `bash`/`powershell` tool call before the shell sees it.
 *
 * Why this exists: an agent that runs `sleep 3` through `bash` blocks the whole
 * agent turn for nothing — the model call, the tool round trip and every
 * parallel call in the batch wait on a timer that achieves nothing. The
 * sanctioned waits already exist: `on_halt` backgrounds a command and wakes the
 * caller on exit, the `sleep` tool is a bounded pause that resumes the turn,
 * and waiting for a subagent or the user needs no tool at all — end the turn.
 * This guard refuses the one shape that buys none of those.
 *
 * The decision is the pure `guardShellSleep` in `lib/sleep-guard.ts`, tested
 * there: what it has to get right is parsing shape, and that needs a table of
 * commands rather than a pi harness. Like the firecrawl guard it never
 * rewrites — pi performs no re-validation after a handler mutates `event.input`,
 * so a rewrite that misfires runs a command nobody wrote, while a refusal costs
 * one round trip and tells the agent what to do instead.
 *
 * **Why this handler fails open:** pi blocks the tool when a handler throws, so
 * a bug in a convenience gate must not take down every `bash` call. The
 * fallback for a quiet guard is the sleep running — a blocked turn, the very
 * failure this exists to end — never a wrong action. A fault is complained
 * about once per process, so a guard that faults on every call is not mistaken
 * for one that never fires.
 *
 * **Why the guard is deliberately absent from `on_halt`:** `on_halt` is the
 * sanctioned background path — the answer this refusal sends the agent to.
 * Guarding it would refuse the escape hatch in the same breath as the thing it
 * escapes, and a command the agent was told to background must not be refused
 * for containing the word `sleep`.
 */
import { isToolCallEventType, type ExtensionAPI } from "@earendil-works/pi-coding-agent";

import { guardShellSleep } from "./lib/sleep-guard.js";

/** Set once by the guard's fail-open path, so it complains exactly once. */
let warned = false;

export default function (pi: ExtensionAPI): void {
	// Registered unconditionally: unlike `firecrawl-cli.ts` there is no
	// `loadDotenv` and no environment read — no env fact changes the verdict, so
	// there is nothing to check and no early return.
	pi.on("tool_call", async (event) => {
		// The two tools that hand a command string to a shell. `PowerShellToolInput`
		// is an alias of `BashToolInput` in pi, so one classifier covers both, and
		// without this the guard would quietly never fire on Windows.
		if (!isToolCallEventType("bash", event) && !isToolCallEventType("powershell", event)) return;

		// A `bash`/`powershell` call always carries a string `command` — pi validates
		// tool arguments before this handler runs — so reaching for anything else is
		// a shape change, not a value to judge. Skip it quietly rather than let the
		// property read throw and spend the one warning below on a non-event.
		const command = event.input?.command;
		if (typeof command !== "string") return;

		try {
			const verdict = guardShellSleep(command);
			if (verdict.kind === "block") return { block: true, reason: verdict.reason };
		} catch (error) {
			// Fail open: see the note above. Complained about once per process, so a
			// guard that faults on every call is not mistaken for one that never
			// fires — but the wording says "faulted", not "disabled": the next call
			// still tries.
			if (!warned) {
				warned = true;
				console.error(`[sleep-guard] the sleep guard faulted, this call allowed: ${String(error)}`);
			}
		}
		return undefined;
	});
}