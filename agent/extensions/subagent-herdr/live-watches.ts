/**
 * The durable bridge from the process-local `on_halt` watch registry to a
 * run's on-disk live-watch snapshot.
 *
 * The watchdog publishes watch ids through its `onWatch`/`onSettle` hooks
 * into `lib/on-halt-watches.ts`, which is process-local: a parent process
 * cannot read a child's registry. `publishLiveWatchSnapshot` writes the
 * same set, selected by the same root-session/untagged rule as the
 * child's `pendingWatches` scan, to `live-watches.json` in the run
 * directory, where the parent's approval guard can read it.
 *
 * This module owns publication and the lifecycle hooks only. The snapshot
 * schema lives in `rundir.ts`, and this module never imports
 * `child-done.ts`: the dependency runs one way, from the child adapter
 * into the bridge.
 *
 * @module subagent-herdr/live-watches
 */

import { agentDir } from "../lib/layout.js";
import { pendingUntaggedWatchIds, pendingWatchIdsForSession, releaseWatch, trackWatch } from "../lib/on-halt-watches.js";
import { COMPATIBLE_RUN_ID_PATTERN } from "../lib/run-identity.js";
import { rootSessionIdForProcess } from "../lib/session-identity.js";
import { runDir, writeLiveWatchSnapshot } from "./rundir.js";

/**
 * The watch ids this process owns, by the same selection rule as the
 * child's `pendingWatches` scan: a valid inherited root session owns
 * exactly its own watches; a missing or invalid root id falls back to
 * the untagged watches only.
 */
function ownedPendingWatchIds(env: NodeJS.ProcessEnv): readonly string[] {
  const rootSessionId = rootSessionIdForProcess(env);
  return rootSessionId ? pendingWatchIdsForSession(rootSessionId) : pendingUntaggedWatchIds();
}

/**
 * Publish `watches` (or, when omitted, the currently owned pending
 * watches) as the run's durable live-watch snapshot. A no-op that
 * succeeds when `PI_SUBAGENT_RUN_ID` is absent or invalid, so processes
 * that are not a delegated run never touch the filesystem. Returns
 * `false` when the snapshot could not be written — the previous
 * snapshot is invalidated first, so a failure never leaves a stale
 * document behind.
 */
export function publishLiveWatchSnapshot(env: NodeJS.ProcessEnv, watches?: readonly string[], agentDirPath?: string): boolean {
  const runId = env.PI_SUBAGENT_RUN_ID;
  if (!runId || !COMPATIBLE_RUN_ID_PATTERN.test(runId)) return true;
  // The launch env's run dir is authoritative when present (the child
  // already reads it directly for holds); derive from the agent dir
  // only for processes that know their run id but not their run dir.
  const runDirPath = env.PI_SUBAGENT_RUN_DIR ? env.PI_SUBAGENT_RUN_DIR : runDir(agentDirPath ?? agentDir(), runId);
  return writeLiveWatchSnapshot(runDirPath, runId, watches ?? ownedPendingWatchIds(env));
}

/** The `on_halt` watchdog hooks that keep the durable snapshot in step. */
export interface LiveWatchHooks {
  onWatch(id: string, rootSessionId?: string): void;
  onSettle(id: string): void;
}

/**
 * Hooks that mutate the process-local registry first and then publish
 * the resulting set, so a snapshot never lags the registry. Publication
 * failures never throw into the watchdog: the registry mutation has
 * already happened, and a failed write has invalidated the old snapshot
 * rather than leaving it stale.
 */
export function createLiveWatchHooks(env: NodeJS.ProcessEnv, agentDirPath?: string): LiveWatchHooks {
  const publish = (): void => {
    try {
      publishLiveWatchSnapshot(env, undefined, agentDirPath);
    } catch {
      // Never propagate: the watchdog's wake delivery must not depend on
      // the durable snapshot being writable.
    }
  };
  // Initialize/refresh at factory creation so the snapshot proves the
  // current set (including the empty set) even before the first watch.
  publish();
  return {
    onWatch(id: string, rootSessionId?: string): void {
      trackWatch(id, rootSessionId);
      publish();
    },
    onSettle(id: string): void {
      releaseWatch(id);
      publish();
    },
  };
}
