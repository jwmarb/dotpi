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
 * `withHost` sets the ambient host for the duration of `fn`, promises included: the slot is
 * an `AsyncLocalStorage` (Task 14 carried finding 4), so a deep store operation that runs
 * after an `await` still sees the host the call named — and two overlapping calls for
 * different hosts never see each other's host.
 *
 * The environment axis (plan 2026-12-13): `remoteEnabled()` is configured AND the current
 * environment routes remotely — a configured session in a LOCAL environment is local
 * everywhere (decision 1), and `activeHost()` resolves the per-call `host` override
 * (which never moves the environment) over the environment's host. `stampEnvLine` carries
 * decision 4: the trio's results say where they ran with a `[env …]` line.
 */
import { AsyncLocalStorage } from "node:async_hooks";
import { Type, type TSchema } from "typebox";

import { hostNames, opsFor, remoteConfig, remoteCwds } from "../../lib/remote-tunnel.js";
import { LOCAL_ENV, currentEnvHost, envLabel } from "../../lib/remote-env.js";
import type { RemoteOps } from "../../lib/remote-protocol.js";

let injected: RemoteOps | undefined;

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

/**
 * Configured AND the current environment routes remotely — the environment axis:
 * a configured session in a LOCAL environment is local everywhere (decision 1:
 * local is the unconditional default, so `currentEnvHost()`'s undefined is the
 * signal). The trio's `host` parameter is declared only while this is true, so a
 * local-environment session never offers it — a call cannot name a host the
 * environment refuses to route to.
 */
export function remoteEnabled(): boolean {
  return remoteConfig() !== undefined && currentEnvHost() !== undefined;
}

/**
 * Run `fn` with `host` as the ambient host (undefined ⇒ the configured default).
 *
 * Task 14 carried finding 4: the ambient slot used to be a module-global
 * (`hostOverride`) with a restore chained on settlement — two overlapping
 * tool calls for DIFFERENT hosts were last-writer-wins during an await, so
 * a deep store operation that ran after an `await` could see the other
 * call's host. The slot is now an `AsyncLocalStorage`: each `withHost` run
 * carries its own host through every await inside `fn` (and through nested
 * runs), concurrent calls never see each other's host, and code outside the
 * run falls back to the current environment's host exactly as the restore did (undefined ⇒ local).
 */
const hostSlot = new AsyncLocalStorage<string | undefined>();

export function withHost<T>(host: string | undefined, fn: () => T): T {
  return hostSlot.run(host, fn);
}

/**
 * The ambient host: the innermost `withHost` run (the per-call `host` override,
 * which never moves the environment), else the current environment's host —
 * `undefined` for local.
 */
export function activeHost(): string | undefined {
  return hostSlot.getStore() ?? currentEnvHost();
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

/**
 * The host a stored key embeds (`host::path`), or `undefined` when the key carries
 * none — the repair-side inverse of `fileKey` for the one store whose key must
 * survive a host change: a cut intent left by a crash on host B must replay
 * against B, never the ambient host of the edit that found it.
 */
export function hostOfKey(path: string): string | undefined {
  const prefix = path.match(/^[^/]*?::(?=\/)/)?.[0];
  return prefix === undefined ? undefined : prefix.slice(0, -2);
}

/** The `host` tool parameter: one literal per configured host. Called only when enabled. */
export function hostParamSchema(): TSchema {
  return Type.Optional(Type.Union(hostNames().map((name) => Type.Literal(name))));
}

/**
 * Decision 4 (environment axis): the `[env …]` line rides the trio's results — the
 * vendored tools route by the environment silently, so the result says where it ran.
 *
 * Inert without configuration: the result is returned untouched (the Global Constraint,
 * byte-identical). With a configuration the label names the call's EFFECTIVE routing — a
 * remote environment routes the call (the `withHost` slot overrides per call, never
 * moving the environment); a local environment is local everywhere, so the label says
 * `local`. The line appends to the LAST text block (a new text block when the result
 * carries none), so image blocks and every other field survive untouched.
 */
export function stampEnvLine<T extends { content: ReadonlyArray<{ type: string; text?: string }> }>(result: T): T {
  const cfg = remoteConfig();
  if (!cfg) return result; // inert without configuration: byte-identical
  const host = remoteEnabled() ? activeHost() : undefined;
  const line = `[env ${envLabel(cfg, host ?? LOCAL_ENV, remoteCwds())}]`;
  const content = result.content.map((block) => ({ ...block }));
  let stamped = false;
  for (let i = content.length - 1; i >= 0; i--) {
    const block = content[i]!;
    if (block.type === "text") {
      content[i] = { ...block, text: `${block.text ?? ""}\n\n${line}` };
      stamped = true;
      break;
    }
  }
  if (!stamped) content.push({ type: "text", text: line });
  // SAFETY: the stamp only appends a line to text blocks and copies every other field;
  // the content array's element type widens structurally, which the pi boundary revalidates.
  return { ...result, content } as unknown as T;
}
