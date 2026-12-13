/**
 * The remote operations seam for the vendored pi-better-edit (pi-remote plan Task 11).
 *
 * Inert by absence — the Global Constraint: with no `remoteAgent` settings every function
 * here behaves exactly as the npm package did. `remoteEnabled()` is false, `fileKey` is the
 * identity, `remoteOps()` is undefined, and the tools register no `host` parameter. With a
 * configuration, the byte-level file layer (`fs-write.ts`) and the three tool executes route
 * through the pi-remote tunnel: `opsFor` (lib/remote-tunnel.ts) is the single policy gate —
 * path policy, refusal, tunnel readiness — and there is NO silent local fallback: a configured
 * host whose tunnel is not ready is a loud error naming the host, never local execution.
 *
 * Keying (Review Focus 6): the same path on two hosts is two files, so every store key is
 * `host::path` in remote mode and the plain path locally — byte-identical to the npm package's
 * keys, so no store migration. `unfileKey` is the inverse, for the few rows whose stored path
 * feeds file I/O back (undo-transaction members, cut repair).
 *
 * `setRemoteOps` is the injection seam — a host that already holds ready ops (Task 9's
 * pi-remote, after `startAll`) can push them; the production path resolves per call through
 * `opsFor(activeHost())`, which is what makes a `host` parameter on a call route to THAT
 * host's tunnel instead of an injected one. An injected ops whose host does not match the
 * active one is never used silently — the mismatch falls through to the per-host gate.
 *
 * `withHost` sets the ambient host for the duration of `fn`, promises included: the restore
 * chains on the result, so a deep store operation that runs after an `await` still sees the
 * host the call named. Overlapping calls for different hosts share one ambient slot — the
 * last writer wins during an await; single-flight tool execution per session is the assumption.
 */
import { Type, type TSchema } from "typebox";

import { hostNames, opsFor, remoteConfig } from "../../lib/remote-tunnel.js";
import type { RemoteOps } from "../../lib/remote-protocol.js";

let injected: RemoteOps | undefined;
let hostOverride: string | undefined;

/** Install (or clear) the ops a host holder already resolved — the injection seam. */
export function setRemoteOps(ops: RemoteOps | undefined): void {
  injected = ops;
}

/**
 * The ops for the active host, or undefined when remote mode is off. In remote mode this
 * resolves through `opsFor`, which THROWS when the host's tunnel is not ready — the loud
 * error is the contract, never a quiet undefined that would fall back to local I/O.
 */
export function remoteOps(): RemoteOps | undefined {
  if (!remoteEnabled()) return undefined;
  const host = activeHost();
  if (injected !== undefined && injected.host === host) return injected;
  return opsFor(host);
}

/** Configured at all — the one question the inertness rule turns on. */
export function remoteEnabled(): boolean {
  return remoteConfig() !== undefined;
}

/**
 * Run `fn` with `host` as the ambient host (undefined ⇒ the configured default), restoring
 * the previous one when `fn` returns or settles. Sync and async `fn` both restore correctly:
 * a promise result chains the restore on settlement.
 */
export function withHost<T>(host: string | undefined, fn: () => T): T {
  const previous = hostOverride;
  hostOverride = host;
  let result: T;
  try {
    result = fn();
  } catch (error) {
    hostOverride = previous;
    throw error;
  }
  if (result instanceof Promise) {
    return result.then(
      (value) => {
        hostOverride = previous;
        return value;
      },
      (error: unknown) => {
        hostOverride = previous;
        throw error;
      },
    ) as T;
  }
  hostOverride = previous;
  return result;
}

/** The ambient host: the innermost `withHost`, else the configured default. */
export function activeHost(): string | undefined {
  return hostOverride ?? remoteConfig()?.default;
}

/** The store key for `path` (Review Focus 6): `host::path` in remote mode, `path` locally. */
export function fileKey(path: string): string {
  const host = activeHost();
  return remoteEnabled() && host !== undefined ? `${host}::${path}` : path;
}

/**
 * The inverse of `fileKey` for a stored path that feeds file I/O back. Local mode is the
 * identity (keys never carry a prefix). In remote mode a plain absolute path passes through
 * untouched — the strip only matches a `<host>::` prefix immediately before a `/`, so a
 * filename that merely contains `::` is never shortened.
 */
export function unfileKey(path: string): string {
  if (!remoteEnabled()) return path;
  return path.replace(/^[^/]*?::(?=\/)/, "");
}

/** The `host` tool parameter: one literal per configured host. Called only when enabled. */
export function hostParamSchema(): TSchema {
  return Type.Optional(Type.Union(hostNames().map((name) => Type.Literal(name))));
}
