/**
 * Ralph loop — session wiring. Registers `/ralph-loop`, `/ulw-loop`, and
 * `/loop-stop`.
 *
 * The loop is a state machine driven by pi's `agent_settled` event, which is
 * the one event that fires only after auto-retry and auto-compaction have
 * settled — i.e. the agent has genuinely stopped rather than paused. On each
 * settle the loop either detects completion and stops, or injects a
 * continuation prompt and lets the agent go again.
 *
 * Constraints discovered by reading pi's own sources rather than guessing:
 *
 *  1. `agent_settled` is emitted from inside `_runAgentPrompt`'s `finally`
 *     block (`core/agent-session.js`), and `prompt()` throws when the agent is
 *     still streaming. So a continuation is dispatched from `setTimeout(0)`,
 *     after the stack unwinds — never inline in the handler.
 *  2. `ctx.sessionManager` is a `ReadonlySessionManager`, which does NOT expose
 *     `getLastAssistantText()` (that lives on the full session/RPC surface).
 *     The final assistant text is therefore captured from `message_end`.
 *  3. `tool_execution_end` carries no `args`, only `result` — file paths are
 *     collected from `tool_execution_start`.
 *
 * Aborts stop the loop. If the user hits escape, the assistant message lands
 * with `stopReason: "aborted"`; continuing would be the extension fighting the
 * human, which is the one thing an auto-continuation must never do.
 *
 * Only one loop runs per session; starting a second replaces the first.
 *
 * @see lib.ts for the pure logic (parsing, completion/stall detection, prompts)
 */
import { chmod, mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type {
	ExtensionAPI,
	ExtensionContext,
} from "@earendil-works/pi-coding-agent";
import {
	DEFAULT_MAX_ITERATIONS,
	type LoopState,
	type StopReason,
	parseArgs,
	renderContinuation,
	renderOpening,
	statusLine,
	stopMessage,
	DEFAULT_MAX_VERIFICATIONS,
	renderRejection,
	type VerificationResult,
	decideVerificationTransition,
	nextVerificationRound,
	renderExtensionQuestion,
	settlePlan,
	type VerificationSource,
} from "./lib.js";
import { type Baseline, captureBaseline, runGate } from "./gate.js";
import { ensureImage } from "./image.js";
import { runRuntimeGate } from "./runtime-gate.js";
import { piExecutable } from "../lib/runtime.js";
import { probeSessionAsync, type SessionAsyncActivity } from "../lib/session-async.js";
import { rootSessionIdForProcess } from "../lib/session-identity.js";
import { createAsyncReconciler } from "./reconciliation.js";

/** Footer status key. */
const STATUS_KEY = "ralph-loop";

/**
 * Tools whose use counts as "changed something on disk".
 *
 * Deliberately matches the tools this install actually registers — pi core
 * (`write`, `edit`) plus pi-better-edit (`edit`, `undo_last_edit`). Inventing
 * names like `multi_edit` or `apply_patch` would be dead weight that silently
 * never matches, which is worse than a short list.
 */
const WRITE_TOOLS = new Set(["write", "edit", "undo_last_edit"]);

/**
 * Shell commands that write. `bash` is the main way work reaches disk for many
 * agents (heredocs, `sed -i`, `git commit`, `mv`), and counting it as read-only
 * would throw away the strongest progress signal and cause false stalls. Only a
 * writing *shape* counts, so `grep`/`ls`/`cat` probing stays read-only.
 */
const WRITING_SHELL = /(^|[|;&]\s*)(tee|touch|mkdir|mv|cp|rm|install|patch|git\s+(commit|apply|checkout|mv|rm|add)|npm|bun|pnpm|yarn|cargo|make)\b|>>?\s*\S|sed\s+(-\w*i|--in-place)|python3?\s+-c/;

/**
 * How long to wait for a dispatched continuation to actually start a turn
 * before declaring the loop dead. Generous: the send only has to *begin*, and a
 * busy machine should not trip this.
 */
const DISPATCH_TIMEOUT_MS = 30_000;

/**
 * The agent definition the gate runs as. Its model and tool allowlist are read
 * from `agent/agents/advisor.md`, so the gate stays in sync with the fleet
 * definition instead of hard-coding a model here.
 */
const GATE_AGENT = "advisor";

/**
 * Fallback model if the agent definition cannot be read. Matches advisor.md's
 * declared model so behaviour does not silently change.
 */
export const GATE_FALLBACK_MODEL = "openai/gpt-5.6-sol";

/** Tool argument keys that carry a file path, in preference order. */
const PATH_KEYS = ["path", "file", "file_path", "filePath"] as const;

export default function activate(pi: ExtensionAPI): void {
	/** The active loop, or undefined when no loop is running. */
	let state: LoopState | undefined;

	/** Handle of the queued continuation, so it can be cancelled on stop. */
	let pendingContinuation: ReturnType<typeof setTimeout> | undefined;

	/**
	 * Most recent context, kept so the watchdog (which fires from a bare timer,
	 * outside any event) has a UI to report through.
	 */
	let lastCtx: ExtensionContext | undefined;

	/** Increments whenever the loop is stopped, replaced, or the session changes. */
	let loopEpoch = 0;

	/** Probe the shared session activity for `ctx`'s root session. Fails open to zero. */
	const probeActivity = (ctx?: ExtensionContext): SessionAsyncActivity => {
		try {
			const rootSessionId = rootSessionIdForProcess(
				process.env,
				ctx?.sessionManager?.getSessionId?.(),
			);
			return rootSessionId === undefined ? { pending: false, count: 0 } : probeSessionAsync(rootSessionId);
		} catch {
			return { pending: false, count: 0 };
		}
	};

	/**
	 * Polls the shared probe while a settle has paused the loop on pending
	 * async work and resumes once the work is gone and the grace elapsed.
	 * The `resume` callback re-checks the epoch, queued messages, and the
	 * probe before delegating to reconciler-mode `evaluateSettle`.
	 */
	const reconciler = createAsyncReconciler({
		probe: () => probeActivity(lastCtx),
		resume: () => {
			const ctx = lastCtx;
			if (!ctx || !state || state.stopping || state.awaitingDecision || state.verifying) return;
			const epochAtResume = loopEpoch;
			try {
				if (ctx.hasPendingMessages()) return;
			} catch {
				return;
			}
			if (loopEpoch !== epochAtResume) return;
			if (probeActivity(ctx).pending) return;
			evaluateSettle(ctx, "reconciler");
		},
		hasPendingMessages: () => lastCtx?.hasPendingMessages() ?? false,
		now: () => Date.now(),
		setTimer: (callback, delayMs) => {
			const handle = setTimeout(callback, delayMs);
			return { unref: () => handle.unref() };
		},
		clearTimer: (handle) => clearTimeout(handle as ReturnType<typeof setTimeout>),
	});

	/**
	 * Repository state when the current loop started, so the gate can tell the
	 * loop's own work from changes that were already in the tree.
	 */
	let baseline: Baseline | undefined;

	/**
	 * Every path the loop has been observed touching, across all iterations.
	 *
	 * Separate from the per-iteration `files` buffer, which resets each turn: the
	 * gate wants the whole loop's footprint, not the last turn's. Advisory only —
	 * shell writes are inferred, so this can be incomplete, and the gate prompt
	 * says so.
	 */
	let touchedPaths = new Set<string>();

	/**
	 * Findings from the most recent gate rejection, so resuming past the cap can
	 * re-send them instead of a generic continuation.
	 */
	let lastRejection: string | undefined;

	/** Which gate produced `lastRejection`, so a resend keeps the right framing. */
	let lastRejectionKind: "static" | "runtime" = "static";

	/**
	 * Absolute path of the running `pi` binary.
	 *
	 * `process.argv[1]` is the script pi was launched as, which is exactly the
	 * binary that owns the extension alias map and the litellm provider. Resolving
	 * `pi` off `PATH` instead would risk finding a different install (see the root
	 * AGENTS.md note on the pre-rename `@mariozechner` copy). Under a compiled pi
	 * (Pi-Bolt) `argv[1]` is a virtual `/$bunfs` path, so the executable is used.
	 */
	const piBinaryPath = (): string => piExecutable();

	/** Drop any queued continuation. */
	const cancelPendingContinuation = (): void => {
		if (pendingContinuation !== undefined) {
			clearTimeout(pendingContinuation);
			pendingContinuation = undefined;
		}
	};

	/** Tool names seen during the current iteration. */
	let tools: string[] = [];
	/** File paths touched during the current iteration. */
	let files: string[] = [];
	/** Whether the current iteration wrote to disk. */
	let wrote = false;
	/** Text of the most recent assistant message. */
	let lastText: string | undefined;
	/** Stop reason of the most recent assistant message. */
	let lastStop: string | undefined;

	/** Reset per-iteration observation buffers. */
	const resetObservations = (): void => {
		tools = [];
		files = [];
		wrote = false;
		lastText = undefined;
		lastStop = undefined;
	};

	/**
	 * Update (or clear) the footer status. The ⏸ marker counts the pending
	 * async work owned by the current root session, so the marker a user
	 * sees is the work the loop is waiting on. `agent_start` refreshes it
	 * too, so ⏸ can render mid-turn: it marks waiting, not idleness.
	 */
	const showStatus = (ctx: ExtensionContext): void => {
		ctx.ui.setStatus(STATUS_KEY, state ? statusLine(state, probeActivity(ctx).count) : undefined);
	};

	/**
	 * Stop the loop and report why.
	 *
	 * Marks the state `stopping` before clearing it, so a continuation already
	 * queued on the macrotask queue sees the flag and does nothing.
	 */
	const stop = (ctx: ExtensionContext, reason: StopReason): void => {
		if (!state) return;
		reconciler.cancel(loopEpoch);
		loopEpoch += 1;
		state.stopping = true;
		const message = stopMessage(state, reason);
		state = undefined;
		cancelPendingContinuation();
		resetObservations();
		ctx.ui.setStatus(STATUS_KEY, undefined);
		ctx.ui.notify(message, reason === "complete" ? "info" : "warning");
	};

	/**
	 * Send the next continuation on a fresh macrotask.
	 *
	 * The deferral is not cosmetic. `agent_settled` is emitted from inside
	 * `_runAgentPrompt`'s `finally` *after* `_isAgentRunActive` has already been
	 * set false, so `prompt()` would not refuse the call — it would re-enter
	 * `_runAgentPrompt` within the outer run's own `finally`, nesting agent runs
	 * and emitting a nested `agent_settled` per level. Yielding to the macrotask
	 * queue first lets the outer run finish unwinding.
	 *
	 * The send is wrapped: `pi.sendUserMessage` calls `assertActive()`
	 * synchronously, which throws once the extension runtime has been
	 * invalidated (`/reload`, new session, session switch). An uncaught throw
	 * from a timer callback reaches pi's `uncaughtException` handler, which
	 * exits the process — a loop must never be able to kill the session.
	 */
	const dispatchPrompt = (prompt: string): void => {
		if (!state || state.stopping) return;
		const snapshot = state;
		const dispatchEpoch = loopEpoch;
		cancelPendingContinuation();
		pendingContinuation = setTimeout(() => {
			pendingContinuation = undefined;
			// Identity check, not just a null check: `startLoop` replaces `state`
			// wholesale, so a timer from the previous loop must not fire into its
			// successor (it would send the old goal and wipe the new buffers).
			if (state !== snapshot || snapshot.stopping || loopEpoch !== dispatchEpoch) return;
			try {
				// A queued user message owns the next turn, and a throw from
				// hasPendingMessages means the runtime is gone: send nothing.
				if (lastCtx?.hasPendingMessages()) return;
			} catch {
				return;
			}
			resetObservations();
			snapshot.dispatchedAt = Date.now();
			try {
				// expandPromptTemplates:false — a goal starting with "/" must never be
				// re-dispatched as a slash command.
				pi.sendUserMessage(prompt, { expandPromptTemplates: false });
			} catch {
				// The runtime went away under us; abandon the loop silently — there is
				// no live UI left to notify through.
				state = undefined;
			}
		}, 0);

		// Watchdog: if the send was rejected, no turn starts and no `agent_settled`
		// ever arrives, so nothing would re-enter the state machine and the footer
		// would advertise a loop that is actually dead. `agent_start` clears
		// `dispatchedAt`; if it is still set well after the send, give up cleanly.
		setTimeout(() => {
			if (state !== snapshot || snapshot.stopping || loopEpoch !== dispatchEpoch) return;
			if (snapshot.dispatchedAt === undefined) return;
			if (!lastCtx) return;
			stop(lastCtx, "error");
		}, DISPATCH_TIMEOUT_MS);
	};

	/** Send the ordinary "keep going" continuation. */
	const dispatchContinuation = (stalled: boolean): void => {
		if (!state || state.stopping) return;
		dispatchPrompt(renderContinuation(state, stalled));
	};

	// --- Observation: what did this iteration actually do? -------------------

	// Reset on the real turn boundary, not only when the loop itself dispatches.
	// Otherwise a turn the loop skipped (queued user message) or a user-initiated
	// turn leaves stale tools/files behind — they accumulate across turns and
	// inflate apparent progress — and a stale `lastStop`/`lastText` could be read
	// as completion one settle too late.
	pi.on("agent_start", (_event, ctx) => {
		reconciler.agentStart(loopEpoch);
		cancelPendingContinuation();
		if (!state) return;
		// The send landed and a turn is really running — disarm the watchdog.
		state.dispatchedAt = undefined;
		resetObservations();
		// Refresh the footer the moment a resumed turn starts:
		// showStatus re-reads the probe, so a marker for async work
		// that has since finished does not survive into the new turn.
		showStatus(ctx);
	});

	pi.on("tool_execution_start", (event) => {
		if (!state) return;
		tools.push(event.toolName);
		if (WRITE_TOOLS.has(event.toolName)) {
			wrote = true;
		}
		const args = event.args as Record<string, unknown> | undefined;
		if (args) {
			for (const key of PATH_KEYS) {
				const value = args[key];
				if (typeof value === "string") {
					files.push(value);
					// Also accumulate across the whole loop, for the gate's evidence.
					touchedPaths.add(value);
					break;
				}
			}
			// A shell command is both a possible write and a distinguishing mark for
			// the fingerprint: two turns running *different* commands are doing
			// different work even when neither touches a file.
			const command = args.command;
			if (typeof command === "string") {
				files.push(`$ ${command}`);
				if (WRITING_SHELL.test(command)) {
					wrote = true;
				}
			}
		}
	});

	// ReadonlySessionManager has no getLastAssistantText(), so the final text and
	// stop reason are captured here as messages finalize.
	pi.on("message_end", (event) => {
		if (!state) return;
		const message = event.message as {
			role?: string;
			content?: unknown;
			stopReason?: string;
		};
		if (message.role !== "assistant") return;

		lastStop = message.stopReason;
		let text = "";
		if (Array.isArray(message.content)) {
			for (const part of message.content) {
				const chunk = part as { type?: string; text?: string };
				if (chunk.type === "text" && typeof chunk.text === "string") {
					text += chunk.text;
				}
			}
		}
		lastText = text;
	});

	// --- The loop edge -------------------------------------------------------

	/**
	 * The settle decision. `event` mode is the `agent_settled` edge: pending
	 * activity pauses (or feeds the reconciler while already paused);
	 * `reconciler` mode is entered only by the reconciler's `resume`, after
	 * its epoch/queued/zero checks, and applies the ordinary `settlePlan`
	 * side effects. There is no second continuation path. Queued user
	 * messages and aborted/error settles are handled before the pending
	 * pause below, mirroring `settlePlan`'s order: a pause must never
	 * swallow a turn the user or the runtime has already decided.
	 */
	const evaluateSettle = (ctx: ExtensionContext, mode: "event" | "reconciler"): void => {
		lastCtx = ctx;
		if (!state) return;
		// Latches before the probe: settlePlan ignores a latched-down settle
		// anyway, and on an invalidated runtime `ctx.hasPendingMessages()` can
		// throw — pi's accessor asserts the run is still active.
		if (state.stopping || state.awaitingDecision || state.verifying) return;
		const activity = probeActivity(ctx);
		// Keep these early guards in sync with settlePlan in lib.ts: a queued
		// message owns the next turn, and an aborted/error turn must stop the loop
		// instead of being forgotten while the reconciler polls for pending work to
		// clear. They outrank the async pause, exactly as in settlePlan; check both
		// before pausing or feeding the reconciler. A throw from hasPendingMessages
		// means the runtime is gone, so ignore the settle rather than pausing.
		let hasPending: boolean;
		try {
			hasPending = ctx.hasPendingMessages();
		} catch {
			return;
		}
		if (hasPending) return;
		if (lastStop === "aborted") {
			stop(ctx, "cancelled");
			return;
		}
		if (lastStop === "error") {
			stop(ctx, "error");
			return;
		}
		if (mode === "event" && activity.pending) {
			reconciler.pause(loopEpoch, activity);
			showStatus(ctx);
			return;
		}
		if (mode === "event" && reconciler.isPaused(loopEpoch)) {
			reconciler.settled(loopEpoch, activity);
			return;
		}
		if (mode === "reconciler") {
			if (activity.pending) {
				reconciler.pause(loopEpoch, activity);
				showStatus(ctx);
				return;
			}
			if (reconciler.isPaused(loopEpoch)) {
				reconciler.settled(loopEpoch, activity);
				return;
			}
			reconciler.cancel(loopEpoch);
		}
		// The decision is the pure `settlePlan` in lib.ts — its order (latches,
		// queued user message, aborted/error, the async pause, progress
		// accounting, completion, stall ceiling, cap) is unit-tested there.
		// `hasPending` was already read above, ahead of the pause, so it
		// is reused here rather than re-queried.
		const plan = settlePlan(state, {
			lastStop,
			lastText,
			toolNames: tools,
			filePaths: files,
			wroteFiles: wrote,
			hasPendingMessages: hasPending,
			pendingAsyncCount: activity.count,
		});
		if (plan.kind === "ignore") return;
		if (plan.kind === "pause") {
			reconciler.pause(loopEpoch, activity);
			showStatus(ctx);
			return;
		}
		if (plan.progress) {
			state.stallCount = plan.progress.stallCount;
			state.nudged = plan.progress.nudged;
			state.lastFingerprint = plan.progress.lastFingerprint;
		}
		switch (plan.kind) {
			case "stop":
				stop(ctx, plan.reason);
				return;
			case "verify":
				void verifyCompletion(ctx, plan.claim);
				return;
			case "ask-extension":
				void askToContinue(ctx);
				return;
			case "continue":
				state.iteration = plan.nextIteration;
				showStatus(ctx);
				dispatchContinuation(plan.stalled);
				return;
			default: {
				const _never: never = plan;
				void _never;
			}
		}
	};

	pi.on("agent_settled", (_event, ctx) => {
		evaluateSettle(ctx, "event");
	});

	/**
	 * Audit a completion claim, then act on the verdict.
	 *
	 * Detached (`void`-called) from the settled handler: the audit is a child
	 * process taking tens of seconds, and `agent_settled` handlers must return
	 * promptly. `pi.exec` is async, so awaiting it here does not block the event
	 * loop — the hazard being managed is state re-entry, not CPU blocking.
	 *
	 * Every exit path clears the `verifying` latch and re-checks that the loop it
	 * started with is still the live one, because anything can happen across an
	 * await: `/loop-stop`, a session switch, or a replacement loop.
	 *
	 * @param ctx Context at the time of the claim.
	 * @param claim The agent's final message — the claim under audit.
	 */
	const verifyCompletion = async (
		ctx: ExtensionContext,
		claim: string,
	): Promise<void> => {
		const snapshot = state;
		if (!snapshot || snapshot.stopping) return;

		snapshot.verifying = true;
		const round = nextVerificationRound(snapshot);
		snapshot.verifications = round.verifications;
		const budget = round.budgetLabel;

		/** Act on the decisive verdict via the pure transition policy. */
		const finish = (decided: VerificationResult, from: VerificationSource): void => {
			snapshot.verifying = false;
			snapshot.verifyPhase = undefined;

			// The loop may have been stopped or replaced while the gate ran. A stale
			// verdict must never stop or steer its successor.
			if (state !== snapshot || snapshot.stopping) return;

			const transition = decideVerificationTransition(snapshot, decided, from);

			// Remember findings for any future cap-extension re-send.
			if (decided.verdict === "reject") {
				lastRejection = decided.findings;
				lastRejectionKind = from;
			}

			if (transition.kind === "stop") {
				if (transition.notice) ctx.ui.notify(transition.notice, "warning");
				stop(ctx, transition.reason);
				return;
			}

			if (transition.kind === "ask-extension") {
				void askToContinue(ctx, "rejected");
				return;
			}

			// continue-after-rejection
			ctx.ui.notify(transition.notice, "warning");
			snapshot.iteration = transition.nextIteration;
			showStatus(ctx);
			dispatchPrompt(transition.prompt);
		};

		const evidence = {
			cwd: ctx.cwd,
			startHead: baseline?.startHead,
			startStatus: baseline?.startStatus ?? "",
			touched: [...touchedPaths],
			claim,
		};

		/** Set the footer phase and re-render. */
		const phase = (label: string | undefined): void => {
			if (state !== snapshot) return;
			snapshot.verifyPhase = label;
			showStatus(ctx);
		};

		/** Which gate produced the decisive verdict, for the rejection framing. */
		let kind: "static" | "runtime" = "static";
		let result: VerificationResult;

		try {
			// --- Static pass: advisor reads the repository -------------------------
			if (snapshot.verify === "static" || snapshot.verify === "both") {
				phase("auditing");
				ctx.ui.notify(`Auditing the completion claim (${budget})…`, "info");
				result = await runGate(pi, {
					state: snapshot,
					evidence,
					piBinary: piBinaryPath(),
					agent: GATE_AGENT,
					fallbackModel: GATE_FALLBACK_MODEL,
				});
				// Short-circuit: a static rejection is already actionable, so there is
				// no reason to spend a container run proving it twice.
				if (result.verdict !== "approve") {
					return void finish(result, "static");
				}
			}

			// --- Runtime pass: the verifier executes the project's checks ----------
			if (snapshot.verify === "runtime" || snapshot.verify === "both") {
				kind = "runtime";
				phase("preparing image");
				const image = await ensureImage(pi, ctx.cwd, (message) => {
					phase(message);
					ctx.ui.notify(`Runtime check: ${message}…`, "info");
				});
				if (state !== snapshot || snapshot.stopping) return;

				if (!image.ok) {
					// No image means no executable evidence. Inconclusive, not approval:
					// "I could not run it" must never read as "it works".
					return void finish(
						{ verdict: "inconclusive", findings: "", reason: image.reason },
						"runtime",
					);
				}

				// A writable scratch dir for screenshots and reports, so the project
				// mount can stay read-only. Created per audit and left on disk: it is
				// the evidence behind the verdict.
				let artifacts: string;
				try {
					artifacts = await mkdtemp(join(tmpdir(), "ralph-artifacts-"));
					// World-writable: the container runs as this uid, but a project
					// Dockerfile may declare its own USER.
					await chmod(artifacts, 0o777);
				} catch (err) {
					return void finish(
						{
							verdict: "inconclusive",
							findings: "",
							reason: `could not create an artifacts directory (${err instanceof Error ? err.message : String(err)})`,
						},
						"runtime",
					);
				}

				phase(image.web ? "running tests + UI" : "running tests");
				ctx.ui.notify(
					`Running the project's checks${image.web ? " and driving the UI" : ""} in ${image.built ? "a new" : "the cached"} container (${budget})…`,
					"info",
				);
				result = await runRuntimeGate(pi, {
					state: snapshot,
					evidence,
					image: image.image,
					artifacts,
					web: image.web,
					piBinary: piBinaryPath(),
				});
				return void finish(result, "runtime");
			}

			// Reachable only if verify was flipped off mid-flight; treat as approval
			// of the static pass that already ran.
			return void finish({ verdict: "approve", findings: "" }, kind);
		} catch (err) {
			// The gates are written not to throw; this is belt-and-braces so a
			// surprise cannot leave the latch stuck on.
			return void finish(
				{
					verdict: "inconclusive",
					findings: "",
					reason: err instanceof Error ? err.message : String(err),
				},
				kind,
			);
		} finally {
			snapshot.verifying = false;
			snapshot.verifyPhase = undefined;
		}


	};

	/**
	 * At the cap, offer to extend rather than stopping silently.
	 *
	 * Awaits a dialog, so it re-checks that the loop it started with is still
	 * the live one before acting on the answer.
	 */
	const askToContinue = async (
		ctx: ExtensionContext,
		cause: "no-claim" | "rejected" = "no-claim",
	): Promise<void> => {
		const snapshot = state;
		if (!snapshot) return;

		if (!ctx.hasUI) {
			stop(ctx, "max-iterations");
			return;
		}

		// Latch before awaiting, so further settles are ignored while we ask.
		snapshot.awaitingDecision = true;

		let extend: boolean;
		try {
			extend = await ctx.ui.confirm(
				"Ralph loop — iteration cap reached",
				renderExtensionQuestion(snapshot, cause),
			);
		} finally {
			// Always released, so the flag's lifetime is bounded by this call even if
			// the dialog throws.
			snapshot.awaitingDecision = false;
		}

		// The loop may have been stopped or replaced while the dialog was open.
		if (state !== snapshot || snapshot.stopping) return;

		if (!extend) {
			stop(ctx, "max-iterations");
			return;
		}

		snapshot.maxIterations += DEFAULT_MAX_ITERATIONS;
		snapshot.iteration += 1;
		snapshot.stallCount = 0;
		snapshot.nudged = false;
		showStatus(ctx);
		// After a rejection the useful next prompt is the audit's findings, not a
		// generic "your turn did not end with the tag" (which would be untrue).
		if (cause === "rejected" && lastRejection) {
			dispatchPrompt(renderRejection(snapshot, lastRejection, lastRejectionKind));
			return;
		}
		dispatchContinuation(false);
	};

	// --- Safety: never outlive the thing we are looping on -------------------

	// A new or switched session has its own transcript; a loop carried over from
	// the previous one would be prompting into a context it never saw.
	pi.on("session_start", (_event, ctx) => {
		reconciler.cancel(loopEpoch);
		loopEpoch += 1;
		if (state) stop(ctx, "cancelled");
	});

	// Shutdown reaches THIS closure, whereas a reload's `session_start` arrives on
	// a fresh one — so drop the loop and the queued timer here without touching
	// the UI, which may already be gone.
	pi.on("session_shutdown", () => {
		state = undefined;
		cancelPendingContinuation();
		reconciler.cancel(loopEpoch);
		loopEpoch += 1;
	});

	// --- Commands ------------------------------------------------------------

	/** Shared body of `/ralph-loop` and `/ulw-loop`. */
	const startLoop = async (
		args: string,
		ctx: ExtensionContext,
		ultrawork: boolean,
	): Promise<void> => {
		const options = parseArgs(args, ultrawork);
		const name = ultrawork ? "ulw-loop" : "ralph-loop";

		let task = options.task;
		if (!task) {
			if (!ctx.hasUI) {
				ctx.ui.notify(
					`Usage: /${name} <goal> [--max-iterations=N] [--promise=WORD]`,
					"warning",
				);
				return;
			}
			const entered = await ctx.ui.input(
				ultrawork ? "Ultrawork loop — goal" : "Ralph loop — goal",
				"What should the agent work on until it is done?",
			);
			if (!entered?.trim()) return;
			task = entered.trim();
		}

		if (state) {
			ctx.ui.notify(
				"Replacing the loop already running in this session.",
				"warning",
			);
			state.stopping = true;
			reconciler.cancel(loopEpoch);
			loopEpoch += 1;
		}

		state = {
			...options,
			task,
			iteration: 0,
			stallCount: 0,
			lastFingerprint: undefined,
			stopping: false,
			awaitingDecision: false,
			dispatchedAt: undefined,
			nudged: false,
			verifying: false,
			verifyPhase: undefined,
			verifications: 0,
			maxVerifications: DEFAULT_MAX_VERIFICATIONS,
		};
		resetObservations();
		touchedPaths = new Set();
		lastRejection = undefined;
		lastRejectionKind = "static";
		baseline = undefined;
		lastCtx = ctx;
		showStatus(ctx);

		// Snapshot the repo before the agent touches anything, so the gate can tell
		// the loop's work from what was already dirty. Fire-and-forget: the audit is
		// many turns away, and a slow `git status` must not delay the first prompt.
		if (options.verify !== "off") {
			const snapshot = state;
			void captureBaseline(pi, ctx.cwd).then((result) => {
				if (state === snapshot) baseline = result;
			});
		}

		// Sent as a user message so the transcript reads as the user asking for
		// the goal — which they did.
		pi.sendUserMessage(renderOpening(state), { expandPromptTemplates: false });
	};

	pi.registerCommand("ralph-loop", {
		description:
			"Loop the agent on a goal until it emits <promise>DONE</promise> (--verify[=static|runtime|both] gates completion on an independent audit and/or containerised test run)",
		handler: async (args, ctx) => {
			await startLoop(args, ctx, false);
		},
	});

	pi.registerCommand("ulw-loop", {
		description:
			"Ralph loop at maximum intensity (ultrawork mode); --verify[=static|runtime|both] gates completion",
		handler: async (args, ctx) => {
			await startLoop(args, ctx, true);
		},
	});

	pi.registerCommand("loop-stop", {
		description: "Stop the running ralph/ultrawork loop",
		handler: async (_args, ctx) => {
			if (!state) {
				ctx.ui.notify("No loop is running.", "info");
				return;
			}
			stop(ctx, "cancelled");
		},
	});
}
