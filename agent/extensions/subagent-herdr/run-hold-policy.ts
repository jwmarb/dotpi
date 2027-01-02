/**
 * The run-hold handshake's decision logic, over the `rundir.ts` primitives.
 *
 * `rundir.ts` owns the hold marker's format, lock and primitive reads and
 * writes; this module owns only *decisions* — whether a run counts as held,
 * what an expired or key-rotated reply-wait means, whether a reply is
 * signed, and whether a child's async-wait marker is durable or in step
 * with its watches. Every disk, clock and ownership input is injected
 * through effects objects, so the parent policy and the child helpers are
 * testable without herdr, pi, or the filesystem.
 *
 * Behaviour is deliberately unchanged from the sites this consolidates:
 * `isHeld`/`hasAnyHold` count any present hold, including one past its
 * `timeoutAt`; `isPlanReviewHeld` and the reply/approve guards use in-time
 * (`activeRunHolds`) holds, as does `evaluateExpiry`'s key-rotation leg;
 * its timeout leg cancels only expired holds (`expiredRunHold`, `now >=
 * timeoutAt`); a key-rotated reply-wait cancels only when it is the run's
 * sole live reply-wait; and an async-wait hold is durable only when its
 * stamped `watchIds` exactly match the live set, in order.
 *
 * @module subagent-herdr/run-hold-policy
 */
import type { KeyObject } from "node:crypto";
import {
	activeRunHolds,
	asyncWaitMatchesWatches,
	expiredRunHold,
	findActiveReplyWait,
	staleReplyWaitFor,
	wrapReplyForHold,
	type PlanPointer,
	type RunHold,
	type RunHoldKind,
	type RunHoldOwner,
	type RunHoldState,
	type RunHoldTarget,
	type RunHoldTargetIdentity,
	type RunRecord,
} from "./rundir.js";
import { COMPATIBLE_RUN_ID_PATTERN } from "../lib/run-identity.js";

export interface ReplySender {
	pane: string;
	runId: string;
}

export interface ReplySigningKeys {
	publicKey: string;
	privateKey: KeyObject;
}

export type RunHoldPolicyExpiryDecision =
	| { kind: "none" }
	| {
			kind: "cancel";
			cause: "reply-key-rotated" | "review-timeout" | "reply-timeout" | "cancelled";
			diagnostic: string;
	  };

export type RunHoldPolicyReplyDecision =
	| { kind: "plain" }
	| { kind: "signed"; text: string }
	| { kind: "key-rotated"; soleLiveReplyWait: boolean };

export interface RunHoldPolicyEffects {
	runDirOf(runId: string): string;
	readHoldState(runDir: string): RunHoldState;
	readLiveWatches(runDir: string, runId: string): readonly string[] | undefined;
	removeAllHolds(runDir: string): void;
	isOwned(rec: RunRecord): boolean;
	now(): number;
	// Defaults to the imported `wrapReplyForHold`. The return type is widened
	// to include `null` so a nullish wrap result is treated as plain.
	wrapReply?: (
		privateKey: KeyObject,
		hold: RunHold,
		waitingRunId: string,
		text: string,
		sender: ReplySender,
	) => string | null | undefined;
}

export interface ParentRunHoldPolicy {
	isHeld(rec: RunRecord): boolean;
	isPlanReviewHeld(rec: RunRecord): boolean;
	clearOnTerminal(rec: RunRecord): void;
}

export interface RunHoldPolicy extends ParentRunHoldPolicy {
	hasAnyHold(runDir: string): boolean;
	evaluateExpiry(
		rec: RunRecord,
		sender: ReplySender,
		currentPublicKey: string,
		now?: number,
	): RunHoldPolicyExpiryDecision;
	prepareReplyMessage(
		rec: RunRecord,
		sender: ReplySender,
		keys: ReplySigningKeys,
		text: string,
		now?: number,
	): RunHoldPolicyReplyDecision;
	approveHoldRefusal(rec: RunRecord, now?: number): string | undefined;
	matchesPlanPointerHold(
		runDir: string,
		pointer: PlanPointer,
		recPaneId: string | undefined,
		targetPane: string | undefined,
		now?: number,
	): boolean;
}

const ROTATED_DIAGNOSTIC =
	"reply wait key rotated: the parent restarted with a new reply-signing key and the hold's stamped target public key no longer matches; cancelled instead of waiting for the reply-wait timeout";

/** The first active reply-wait targeting this sender whose stamped target key has rotated, if any. */
function staleReplyWaitForSender(
	state: RunHoldState,
	rec: RunRecord,
	sender: ReplySender,
	now: number,
	currentPublicKey: string,
): RunHold | undefined {
	for (const target of ["orchestrator", "parent"] as const) {
		const stale = staleReplyWaitFor(
			state,
			{ target, targetRunId: rec.runId, fromPane: sender.pane, fromRunId: sender.runId, now },
			currentPublicKey,
		);
		if (stale) return stale;
	}
	return undefined;
}

/** Whether exactly one live (in-time) reply-wait remains in `state` at `now`. */
function isSoleLiveReplyWait(state: RunHoldState, now: number): boolean {
	return activeRunHolds(state, now).filter((h) => h.kind === "reply-wait").length === 1;
}

export function createRunHoldPolicy(effects: RunHoldPolicyEffects): RunHoldPolicy {
	return {
		isHeld(rec: RunRecord): boolean {
			return effects.readHoldState(effects.runDirOf(rec.runId)).holds.length > 0;
		},

		hasAnyHold(runDir: string): boolean {
			return effects.readHoldState(runDir).holds.length > 0;
		},

		isPlanReviewHeld(rec: RunRecord): boolean {
			return activeRunHolds(effects.readHoldState(effects.runDirOf(rec.runId)), effects.now()).some(
				(h) => h.kind === "plan-review",
			);
		},

		clearOnTerminal(rec: RunRecord): void {
			if (!effects.isOwned(rec)) return;
			try {
				effects.removeAllHolds(effects.runDirOf(rec.runId));
			} catch {
				// Lock timeout or fs error: leave the marker in place for a later retry
				// instead of throwing into the lifecycle transition that called us.
			}
		},

		evaluateExpiry(
			rec: RunRecord,
			sender: ReplySender,
			currentPublicKey: string,
			now: number = effects.now(),
		): RunHoldPolicyExpiryDecision {
			const state = effects.readHoldState(effects.runDirOf(rec.runId));
			const stale = staleReplyWaitForSender(state, rec, sender, now, currentPublicKey);
			if (stale && isSoleLiveReplyWait(state, now)) {
				return { kind: "cancel", cause: "reply-key-rotated", diagnostic: ROTATED_DIAGNOSTIC };
			}
			const expired = expiredRunHold(state, now);
			if (!expired) return { kind: "none" };
			if (expired.kind === "plan-review") {
				return { kind: "cancel", cause: "review-timeout", diagnostic: "plan review timed out" };
			}
			if (expired.kind === "async-wait") {
				return { kind: "cancel", cause: "cancelled", diagnostic: "async wait timed out" };
			}
			return { kind: "cancel", cause: "reply-timeout", diagnostic: "reply wait timed out" };
		},

		prepareReplyMessage(
			rec: RunRecord,
			sender: ReplySender,
			keys: ReplySigningKeys,
			text: string,
			now: number = effects.now(),
		): RunHoldPolicyReplyDecision {
			const state = effects.readHoldState(effects.runDirOf(rec.runId));
			const stale = staleReplyWaitForSender(state, rec, sender, now, keys.publicKey);
			if (stale) {
				return { kind: "key-rotated", soleLiveReplyWait: isSoleLiveReplyWait(state, now) };
			}
			for (const target of ["orchestrator", "parent"] as const) {
				const hold = findActiveReplyWait(state, {
					target,
					targetRunId: rec.runId,
					fromPane: sender.pane,
					fromRunId: sender.runId,
					now,
				});
				if (!hold) continue;
				const wrapReply = effects.wrapReply ?? wrapReplyForHold;
				const wrapped = wrapReply(keys.privateKey, hold, rec.runId, text, sender);
				return wrapped == null ? { kind: "plain" } : { kind: "signed", text: wrapped };
			}
			return { kind: "plain" };
		},

		approveHoldRefusal(rec: RunRecord, now: number = effects.now()): string | undefined {
			const runDir = effects.runDirOf(rec.runId);
			const active = activeRunHolds(effects.readHoldState(runDir), now);
			if (!active.some((h) => h.kind === "plan-review")) return "no active plan-review hold";
			if (active.some((h) => h.kind === "reply-wait")) return "an active reply-wait is still waiting";
			if (active.some((h) => h.kind === "async-wait")) {
				// An unavailable snapshot is not an empty set: fail closed. A
				// valid empty or mismatched snapshot is a stale hold, and
				// approval proceeds.
				const live = effects.readLiveWatches(runDir, rec.runId);
				if (live === undefined || active.some((h) => h.kind === "async-wait" && asyncWaitMatchesWatches(h, live))) {
					return "an active async-wait is still waiting";
				}
			}
			return undefined;
		},

		matchesPlanPointerHold(
			runDir: string,
			pointer: PlanPointer,
			recPaneId: string | undefined,
			targetPane: string | undefined,
			now: number = effects.now(),
		): boolean {
			const matching = effects
				.readHoldState(runDir)
				.holds.filter(
					(h) =>
						h.kind === "plan-review" &&
						h.ownerRunId === pointer.runId &&
						h.nonce === pointer.nonce &&
						h.createdAt === pointer.at &&
						h.target === "orchestrator" &&
						h.targetRunId === "" &&
						(!recPaneId || h.ownerPane === recPaneId) &&
						h.targetPane === targetPane &&
						now < h.timeoutAt,
				);
			return matching.length === 1;
		},
	};
}

export type ChildHoldStore = {
	readHolds?: (runDir: string) => readonly RunHold[];
	writeHold?: (runDir: string, hold: RunHold) => boolean;
	clearHold?: (
		runDir: string,
		kind: RunHoldKind,
		target: RunHoldTarget,
		owner?: RunHoldOwner,
		targetIdentity?: RunHoldTargetIdentity,
	) => boolean;
};

export interface ChildAsyncWaitIdentity {
	ownerPane: string;
	ownerRunId?: string;
	target: "parent";
	targetPane: string;
	targetRunId?: string;
}

export interface ChildPlanReviewHoldParams {
	ownerPane: string | undefined;
	ownerRunId: string | undefined;
	routePane: string;
	targetRunId: string | undefined;
	now: number;
}

export interface ChildDurableHoldParams {
	runDir: string | undefined;
	identity: ChildAsyncWaitIdentity | undefined;
	watches: readonly string[] | undefined;
	rootPane: string | undefined;
	ownerPane: string | undefined;
	ownerRunId: string | undefined;
	rootTargetRunId: string | undefined;
	now: number;
}

export interface ChildSyncAsyncWaitHoldParams {
	runDir: string | undefined;
	identity: ChildAsyncWaitIdentity | undefined;
	watches: readonly string[];
	buildHold: (now: number, watches: readonly string[]) => RunHold | undefined;
	now: () => number;
}

/**
 * Identity of a reply-wait hold for the delivered memo: nonce plus target
 * and ownership, so two holds that share a nonce but wait on different
 * senders (or owners) never mask each other.
 */
export function replyWaitKey(hold: RunHold): string {
	return [hold.kind, hold.nonce ?? "", hold.target, hold.targetPane, hold.targetRunId ?? "", hold.ownerPane, hold.ownerRunId ?? ""].join(
		"\0",
	);
}

/**
 * The exact owner/target identity an async-wait hold is stamped with, or
 * `undefined` when no owner pane exists. Run ids are compared exactly,
 * including absence, mirroring `removeRunHold`'s owner semantics; a
 * non-run-id env value is never stamped as `ownerRunId`, so it is never
 * demanded either, but `targetRunId` mirrors the verbatim env value.
 */
export function childAsyncWaitIdentity(env: NodeJS.ProcessEnv): ChildAsyncWaitIdentity | undefined {
	const ownerPane = env.HERDR_PANE_ID;
	if (!ownerPane) return undefined;
	const runId = env.PI_SUBAGENT_RUN_ID;
	const stamped = runId && COMPATIBLE_RUN_ID_PATTERN.test(runId) ? runId : undefined;
	return {
		ownerPane,
		...(stamped !== undefined ? { ownerRunId: stamped } : {}),
		target: "parent",
		targetPane: ownerPane,
		...(runId !== undefined ? { targetRunId: runId } : {}),
	};
}

export function isOwnedAsyncWaitHold(h: RunHold, identity: ChildAsyncWaitIdentity): boolean {
	return (
		h.kind === "async-wait" &&
		h.ownerPane === identity.ownerPane &&
		h.ownerRunId === identity.ownerRunId &&
		h.target === identity.target &&
		h.targetPane === identity.targetPane &&
		h.targetRunId === identity.targetRunId
	);
}

/** Whether `h` is this run's exact plan-review hold: full tuple, including exact run-id absence. */
export function isOwnedPlanReviewHold(h: RunHold, params: ChildPlanReviewHoldParams): boolean {
	return (
		h.kind === "plan-review" &&
		params.now < h.timeoutAt &&
		h.ownerPane === params.ownerPane &&
		h.ownerRunId === params.ownerRunId &&
		h.target === "orchestrator" &&
		h.targetPane === params.routePane &&
		h.targetRunId === params.targetRunId
	);
}

/**
 * Whether this run is waiting on a reply. A `NaN` clock makes every
 * `now < timeoutAt` comparison false, so no hold is provable — the same
 * fail-closed reading `activeRunHolds` gives a broken clock. A read that
 * throws, or a missing run dir / effect, likewise proves no hold. A hold
 * whose reply was already delivered is skipped even if its on-disk clear
 * failed.
 */
export function hasActiveChildReplyWait(
	store: ChildHoldStore,
	runDir: string | undefined,
	now: number,
	deliveredReplyWaits: ReadonlySet<string>,
): boolean {
	if (!runDir || !store.readHolds) return false;
	try {
		return store
			.readHolds(runDir)
			.some((h) => h.kind === "reply-wait" && now < h.timeoutAt && !deliveredReplyWaits.has(replyWaitKey(h)));
	} catch {
		return false;
	}
}

/**
 * Whether a durable (in-time) owned async-wait or plan-review hold exists
 * on disk. An async-wait hold is durable only when its stamped `watchIds`
 * exactly match the current live watch set: a stale hold whose watches
 * cleared or changed, or whose live set is unknown (`undefined`), must not
 * mask an undurable sync.
 */
export function hasDurableChildHold(store: ChildHoldStore, params: ChildDurableHoldParams): boolean {
	const { runDir, identity, watches, rootPane, ownerPane, ownerRunId, rootTargetRunId, now } = params;
	if (!runDir || !store.readHolds || !identity) return false;
	try {
		return store.readHolds(runDir).some(
			(h) =>
				now < h.timeoutAt &&
				((h.kind === "async-wait" && isOwnedAsyncWaitHold(h, identity) && asyncWaitMatchesWatches(h, watches)) ||
					(rootPane !== undefined &&
						isOwnedPlanReviewHold(h, { ownerPane, ownerRunId, routePane: rootPane, targetRunId: rootTargetRunId, now }))),
		);
	} catch {
		return false;
	}
}

/**
 * Keep the durable async-wait marker in step with the live watch set.
 * While watches are pending, the owned hold must carry the exact current
 * `watchIds`; when they clear, only this owner's hold comes down. Present
 * effects are fail-closed: a throwing read, a `false`/throwing write or
 * clear, or a post-write/post-clear state that does not match is `retry`,
 * never a presumed success — and a `false` clear is a retry even when a
 * later read looks clear. Absent effects fail open only on the legacy
 * zero-watch clear: with no `readHolds` there is no marker to sync, and
 * with no `clearHold` there is no clear to prove, so the clear is
 * `cleared`; a missing `writeHold` with real pending watches stays
 * `retry`. Foreign same-kind holds are never read as ours and never
 * rewritten or cleared.
 */
export function syncChildAsyncWaitHold(
	store: ChildHoldStore,
	params: ChildSyncAsyncWaitHoldParams,
): "held" | "cleared" | "retry" {
	const { runDir, identity, watches, buildHold, now } = params;
	if (!runDir || !identity) return watches.length > 0 ? "retry" : "cleared";
	if (watches.length > 0) {
		if (store.readHolds) {
			let existing: RunHold | undefined;
			try {
				existing = store.readHolds(runDir).find((h) => isOwnedAsyncWaitHold(h, identity));
			} catch {
				return "retry";
			}
			if (existing && now() < existing.timeoutAt && asyncWaitMatchesWatches(existing, watches)) {
				return "held";
			}
		}
		if (!store.writeHold) return "retry";
		const hold = buildHold(now(), watches);
		if (!hold) return "retry";
		let written = false;
		try {
			written = store.writeHold(runDir, hold);
		} catch {
			written = false;
		}
		if (!written) return "retry";
		if (!store.readHolds) return "held";
		try {
			const verified = store.readHolds(runDir).find((h) => isOwnedAsyncWaitHold(h, identity));
			if (verified && now() < verified.timeoutAt && asyncWaitMatchesWatches(verified, watches)) {
				return "held";
			}
		} catch {
			return "retry";
		}
		return "retry";
	}
	if (!store.readHolds) return "cleared";
	let hasOwned = false;
	try {
		hasOwned = store.readHolds(runDir).some((h) => isOwnedAsyncWaitHold(h, identity));
	} catch {
		return "retry";
	}
	if (!hasOwned) return "cleared";
	if (!store.clearHold) return "cleared";
	const owner: RunHoldOwner = {
		ownerPane: identity.ownerPane,
		...(identity.ownerRunId !== undefined ? { ownerRunId: identity.ownerRunId } : {}),
	};
	let clearedHold = false;
	try {
		clearedHold = store.clearHold(runDir, "async-wait", "parent", owner, {
			targetPane: identity.targetPane,
			...(identity.targetRunId !== undefined ? { targetRunId: identity.targetRunId } : {}),
		});
	} catch {
		return "retry";
	}
	if (!clearedHold) return "retry";
	try {
		if (store.readHolds(runDir).some((h) => isOwnedAsyncWaitHold(h, identity))) return "retry";
	} catch {
		return "retry";
	}
	return "cleared";
}
