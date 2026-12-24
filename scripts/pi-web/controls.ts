/**
 * controls — the composition seam: the eight control verbs, assembled.
 *
 * Extracted from `daemon.ts`'s `serve()` (C1) so the wiring file stops carrying
 * 250 lines of verb assembly. This module owns NO rule: every verb is the
 * module that already owns it (`prompt.ts`, `abort.ts`, `questionnaire.ts`,
 * `start.ts`, `stop.ts`), and each closure builds ITS OWN effects object from
 * the injected deps — `PromptEffects`, `AbortEffects`, the bridge's
 * `answer`/`cancel`, `StartEffects`, `StopEffects`. There is deliberately no
 * shared effects bag and no new port: the deps are the daemon's existing
 * collaborators, pre-resolved once in `serve()` (socket, queue, CLI arm,
 * clocks, the transcript/status/bridge readers).
 *
 * What stays in `daemon.ts`: the socket lifecycle, the SSE bus and replay
 * ring, the snapshot and transcript caches, `branchOf`/`pendingOf`/
 * `provenStatusOf`, the bridge map and its eviction, the webhook, token and
 * enrollment handling, and the server bind.
 *
 * The proof constants and `thinkingLevelOf` live here because the switch proof
 * is the only thing that reads them; `daemon.ts` re-exports the constants so
 * its public surface is unchanged.
 *
 * @module scripts/pi-web/controls
 */
import type { TranscriptEntry } from "../../agent/extensions/lib/analytics.js";
import { abortRun } from "./abort.js";
import { deliverPrompt } from "./prompt.js";
import type { AnswerTarget } from "./keys.js";
import type { HerdrSocket, SocketReply, defaultCliCall } from "./herdr-socket.js";
import type { ControlResult, Controls } from "./http.js";
import type { QuestionnaireBridge } from "./questionnaire.js";
import type { PaneInjectQueue } from "./queue.js";
import { startSession } from "./start.js";
import { stopSession } from "./stop.js";
import type { AgentStatus, SnapshotPane } from "./snapshot.js";

/**
 * W13 (D10): the window in which a model/thinking switch must appear on the
 * transcript to be PROVEN. The switch is a slash command whose entry pi writes
 * with the turn's first record, so this is the prompt path's own bound plus the
 * late-turn-start slack `prompt.ts` already measures.
 */
export const SWITCH_PROOF_MS = 20_000;
/** Proof-poll cadence inside that window (the same cadence the questionnaire proof uses). */
export const SWITCH_PROOF_POLL_MS = 500;

/**
 * W5 (§4.4): the readiness-poll cadence of the start effect — the socket
 * `agent.start` answers in ~150 ms with `agent_status:"unknown"` and the CLI
 * arm blocks ~4 s until the TUI is interactive-ready; the daemon polls
 * `agent.get` at the same cadence the proof loops use until the status is a
 * real one, so the first prompt never lands in an unready TUI.
 */
export const READY_POLL_MS = 500;

/**
 * W13 follow-up: the level a `thinking_level_change` entry actually carries.
 * `lib/analytics.ts` types only `model_change`; the thinking switch is recorded
 * as `unknown` + the raw line, so the proof reads the line's own `level` field
 * instead of accepting ANY thinking switch as proof of THIS one (a switch to
 * another level is not this switch's proof). Unparsable → undefined, never a
 * proof.
 */
function thinkingLevelOf(entry: TranscriptEntry): string | undefined {
	if (entry.kind !== "unknown" || !entry.line.includes("thinking_level_change")) return undefined;
	try {
		const record = JSON.parse(entry.line) as Record<string, unknown>;
		return typeof record.level === "string" ? record.level : undefined;
	} catch {
		return undefined;
	}
}

/**
 * What the eight verbs need, and nothing they do not. Every field is a
 * collaborator `serve()` already owns — resolved ONCE there (the seams'
 * defaults filled in), so no closure re-reads a seam per call and no verb
 * invents an effect of its own.
 */
export interface ControlsDeps {
	/** The herdr transport's call arm: every verb's `call` effect wraps this. */
	socket: Pick<HerdrSocket, "call">;
	/** D7's per-pane injection queue — every mutating keystroke runs under its lease. */
	queue: PaneInjectQueue;
	/** The CLI verb arm (W13's proof loop needs a delivery to run at all). */
	cliCall: typeof defaultCliCall;
	/** The control loops' clock — the same `seams.now` the queue leases on. */
	now(): number;
	/** The control loops' sleep, advancing that same clock. */
	sleep(ms: number): Promise<void>;
	log(message: string): void;
	/** The pane's session JSONL, as its active branch (the branch the UI renders). */
	branchOf(paneId: string): Promise<readonly TranscriptEntry[]>;
	/** D6: pending is the JSONL signal, and it rolls up to the parent. */
	pendingOf(paneId: string): Promise<boolean>;
	/** The status reading that MAY say `not_found` — and only herdr's error may. */
	provenStatusOf(paneId: string): Promise<AgentStatus | "not_found">;
	/** The pane's ONE questionnaire bridge (#6: one latch per pane, evicted with the tree). */
	bridgeFor(paneId: string): Promise<QuestionnaireBridge | null>;
	/** Refresh the snapshot cache before a read that must see herdr's live state. */
	fetchSnapshot(): Promise<boolean>;
	paneById(paneId: string): SnapshotPane | undefined;
	/** The last non-empty line of the pane's session JSONL, or null. */
	readLastLine(paneId: string): Promise<string | null>;
	/** The caller's current workspace, for `tab create --workspace`. */
	focusedWorkspaceId(): string | undefined;
	/** The randomness a candidate session name draws from. */
	random(): number;
}

/**
 * Assemble the eight verbs. Each closure keeps the effects object its verb
 * module declares, so the per-verb contracts (and their unit tests) are
 * untouched by the move.
 */
export function createControls(deps: ControlsDeps): Controls {
	const { socket, queue, cliCall, now, sleep, log, branchOf, pendingOf, provenStatusOf, bridgeFor, fetchSnapshot, paneById, readLastLine, focusedWorkspaceId, random } = deps;
	const call = (method: string, params: Record<string, unknown>): Promise<SocketReply> => socket.call(method, params);

	/**
	 * W13 (D10): a model/thinking switch is PROVEN from the transcript, not assumed
	 * from a delivered slash command. The design names the entries —
	 * `model_change` / `thinking_level_change` — and `lib/analytics.ts` types the
	 * first and records the second as `unknown` carrying the raw line, so the match
	 * reads both shapes.
	 *
	 * The delivery is the prompt loop's (its own proof: a new user entry or a status
	 * transition); this adds the SWITCH's proof on top. Unproven is reported, never
	 * retried — a second `/model` is a second switch, and the pane may have moved on.
	 */
	const verifiedSwitch = async (pane: string, command: string, what: string, matches: (entry: TranscriptEntry) => boolean): Promise<ControlResult> => {
		// W13 follow-up: STRICT newness. An entry is new only when its id was not
		// on the pre-delivery branch; an id-less entry (the parser's shape for a
		// line it could not fully type) is matched by CONTENT, so an old entry
		// that was already there can never false-confirm the switch — the old code
		// mapped id-less entries to "" and skipped only id-bearing ones, and the
		// matchers accepted ANY model_change without checking it was THIS model.
		const before = await branchOf(pane);
		const knownIds = new Set<string>();
		const knownBodies = new Set<string>();
		for (const entry of before) {
			if (entry.id !== undefined) knownIds.add(entry.id);
			knownBodies.add(JSON.stringify(entry));
		}
		const delivered = await controls.prompt(pane, command);
		if (!delivered.ok) return delivered;
		const deadline = now() + SWITCH_PROOF_MS;
		for (;;) {
			for (const entry of await branchOf(pane)) {
				if (entry.id !== undefined) {
					if (knownIds.has(entry.id)) continue; // an entry that was already there
				} else if (knownBodies.has(JSON.stringify(entry))) {
					continue; // id-less AND identical to a pre-delivery entry: not new
				}
				if (!matches(entry)) continue;
				return { ...delivered, proof: "transcript" };
			}
			if (now() >= deadline) break;
			await sleep(SWITCH_PROOF_POLL_MS);
		}
		log(`${what} switch on ${pane}: delivered but UNVERIFIED — no ${what} entry on the branch within ${SWITCH_PROOF_MS / 1000}s`);
		return { ...delivered, proof: "unverified", reason: `no ${what}_change entry appeared on the transcript within ${SWITCH_PROOF_MS / 1000}s — the switch may not have taken` };
	};

	const controls: Controls = {
		prompt: async (pane, text) => {
			const outcome = await deliverPrompt(pane, text, {
				call,
				cliCall,
				status: provenStatusOf, // #4 + W1: refreshed; `not_found` is herdr's own agent_not_found only — a cold cache reads `unknown`
				branch: branchOf,
				sleep,
				now,
				queue,
				log,
			});
			return outcome.ok ? { ok: true, proof: outcome.proof } : { ok: false, code: outcome.code, reason: outcome.reason };
		},
		answer: async (pane, answers) => {
			// W2: the wire's `answers` is untyped all the way down to
			// `validateAnswers`, which reads `answers.length` — a non-array used to
			// throw out of the control. Guarded here as well as in http.ts, because
			// this seam is the daemon's, not the router's.
			if (!Array.isArray(answers)) return { ok: false, code: "bad-answers", reason: "answers must be an array of {option} | {other} targets" };
			// #6: the pane's ONE bridge — the unproven latch survives a second
			// POST, so a blind re-send of the key program can never fire.
			const bridge = await bridgeFor(pane);
			if (!bridge) return { ok: false, code: "no-questionnaire", reason: "no questionnaire is pending on the JSONL" };
			const outcome = await bridge.answer(answers as readonly AnswerTarget[]);
			return outcome.ok ? { ok: true, delivered: outcome.result } : { ok: false, code: outcome.code, reason: outcome.reason };
		},
		// #7 (D6's measured cancel verb): one `esc` → the widget submits
		// `cancelled:true`, proven the same way — behind its own confirm, and
		// NOT the stop pipeline, which would terminate a healthy session and
		// discard an in-flight turn to cancel one questionnaire. The D10 matrix
		// gates `cancel` on `pending` (http.ts routes it through the same gate).
		cancel: async (pane) => {
			const bridge = await bridgeFor(pane);
			if (!bridge) return { ok: false, code: "no-questionnaire", reason: "no questionnaire is pending on the JSONL" };
			const outcome = await bridge.cancel();
			return outcome.ok ? { ok: true, delivered: outcome.result } : { ok: false, code: outcome.code, reason: outcome.reason };
		},
		abort: async (pane) => {
			// W6: the D7 queue. `abortRun` already takes one and the daemon was not
			// passing it, so an abort's Esc could interleave with a prompt's 4-Enter
			// loop or a questionnaire key program on the same pane.
			const outcome = await abortRun(pane, { call, branch: branchOf, log, queue });
			return outcome.ok ? { ok: true } : { ok: false, code: outcome.code, reason: outcome.reason };
		},
		// A model/thinking switch is a slash command through the SAME verified
		// delivery loop as a prompt — and D10 requires the SWITCH itself to be
		// proven from the transcript afterwards (W13), not merely delivered.
		// W13 follow-up: the proof is THIS switch's — a `model_change` to another
		// model, or a `thinking_level_change` to another level, is not evidence the
		// requested switch took (analytics types only `model_change`; the thinking
		// switch rides the raw line, so `thinkingLevelOf` reads its own `level`).
		setModel: async (pane, model) => verifiedSwitch(pane, `/model ${model}`, "model", (entry) => entry.kind === "model_change" && entry.modelId === model),
		setThinking: async (pane, level) => verifiedSwitch(pane, `/thinking ${level}`, "thinking", (entry) => thinkingLevelOf(entry) === level),
		startSession: async (project, cwd, firstPrompt) => {
			const outcome = await startSession(
				{ project, cwd, firstPrompt },
				{
					call,
					start: async (name, paneId, argv, timeoutMs) => {
						// #2 (§4.4): the params are {name, kind, pane_id, args?,
						// timeout_ms?} — `kind:"pi"` is REQUIRED and the key is
						// `args`, NOT `argv`. And the reply is
						// {ok:true;result} | {ok:false;code;message} (herdr-socket)
						// — there is no `error` key, so reading one made every
						// failed start report SUCCESS: name-collision retries never
						// fired and cleanup never ran.
						const reply = await call("agent.start", { name, kind: "pi", pane_id: paneId, args: argv, timeout_ms: timeoutMs });
						if (!reply.ok) return { ok: false, error: reply.code };
						// W5 (§4.4): the socket arm is ASYNCHRONOUS — it answers in
						// ~150 ms with `agent_status:"unknown"` and the TUI is not
						// interactive-ready; the CLI arm blocks ~4 s until it is. A
						// first prompt typed into an unready TUI is the
						// prompt-undelivered race, so poll `agent.get {target}` until
						// the status is a real one (≠ `unknown`), bounded by the same
						// `timeout_ms` the CLI arm resolves against. At the bound the
						// start is reported UNRESOLVED under herdr's own `timeout`
						// code: start.ts's failure arm then runs the cleanup probe,
						// which keeps the pane open if an agent was ever detected.
						const deadline = now() + timeoutMs;
						for (;;) {
							const probe = await call("agent.get", { target: paneId });
							if (probe.ok) {
								const agent = typeof probe.result.agent === "object" && probe.result.agent !== null ? (probe.result.agent as Record<string, unknown>) : undefined;
								const status = agent !== undefined && typeof agent.agent_status === "string" ? agent.agent_status : undefined;
								if (status !== undefined && status !== "unknown") return { ok: true, error: null };
							}
							if (now() >= deadline) return { ok: false, error: "timeout" };
							await sleep(READY_POLL_MS);
						}
					},
					agentSeen: async (paneId) => {
						// #2b: the stale snapshot cannot contain the pane this call
						// just created — always false meant cleanup could close a
						// pane that DID host an agent (D4: close only when no agent
						// was ever detected). Refresh, then ask herdr directly
						// (§4.5: `target` accepts the pane id).
						await fetchSnapshot();
						if (paneById(paneId)?.agentKind !== undefined) return true;
						const reply = await call("agent.get", { target: paneId });
						return reply.ok;
					},
					prompt: async (paneId, text) => {
						const delivered = await controls.prompt(paneId, text);
						return delivered.ok ? { ok: true } : { ok: false, code: delivered.code };
					},
					close: async (paneId) => {
						// #2b: `pane.close` answers {type:"ok"} (§4.8) — an error
						// reply is an object too, so `!== undefined` read every
						// refusal as closed. Check `reply.ok`.
						const reply = await call("pane.close", { pane_id: paneId });
						return reply.ok;
					},
					workspaceId: async () => {
						// #2b: `panes[0]` is an arbitrary pane, not the caller's.
						// The snapshot's `focused_workspace_id` (§4.1) is herdr's
						// own record of the caller's current workspace (D4:
						// tab.create targets the current workspace); refresh first
						// — focus moves.
						await fetchSnapshot();
						return focusedWorkspaceId();
					},
					random,
					log,
				},
			);
			return outcome.ok ? { ok: true, pane: outcome.paneId, name: outcome.name, ...(outcome.tabId ? { tabId: outcome.tabId } : {}), ...(outcome.workspaceId ? { workspaceId: outcome.workspaceId } : {}) } : { ok: false, code: outcome.code, reason: outcome.detail };
		},
		stopSession: async (pane, opts) => {
			const outcome = await stopSession(
				pane,
				{ confirmed: opts.confirmed, force: opts.force },
				{
					call,
					// W1 + W4: the drain's absence PROOF is `provenStatusOf` —
					// `statusOf`'s snapshot reading (a cold cache or a missing pane is
					// `unknown`, never a synthesized `not_found`), cross-checked with
					// `agent.get` so ONLY herdr's own `agent_not_found` error promotes
					// a reading to `not_found` (§5). The snapshot's `agent_status` is a
					// turn state — a `done` pane hosts a live agent — so it can never
					// answer "is the process gone" by itself; and an `unknown` that
					// still answers `ok` stays `unknown` for the poll to re-ask inside
					// its grace (W4), because `pane_closed` follows ~200 ms later.
					status: provenStatusOf,
					pending: pendingOf,
					readLastLine,
					sleep,
					now,
					// W6: the drain holds the pane's lease, so a prompt's Enter loop or an
					// abort's Esc cannot interleave with its keystrokes.
					queue,
					log,
				},
			);
			return outcome.ok
				? { ok: true, stopped: outcome.stopped, paneClosed: outcome.paneClosed, stepsRun: outcome.stepsRun }
				: { ok: false, code: outcome.code ?? "stop-failed", reason: outcome.detail };
		},
	};

	return controls;
}