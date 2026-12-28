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
import path from "node:path";
import { Type, type TSchema } from "typebox";

import { hostNames, opsFor, remoteConfig, remoteCwds } from "../../lib/remote-tunnel.js";
import { LOCAL_ENV, currentEnvHost, envLabel } from "../../lib/remote-env.js";
import { getRemoteResourceSnapshot, isRemoteResourceSnapshotFor, type RemoteResourceSnapshot } from "../../lib/remote-resource-view.js";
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
 * environment refuses to route to. Inside a `withHost` run the per-call
 * override is the routing host, so an embedded host routes even while the
 * environment itself is local.
 */
export function remoteEnabled(): boolean {
  return remoteConfig() !== undefined && activeHost() !== undefined;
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

// ── Remote read-path resolution (Task 6) ─────────────────────────────────────
//
// `resolveRemoteReadPath` turns a model-supplied `read` target into the one
// absolute REMOTE path the file layer may serve. It never touches the local
// tree: existence is a remote `stat`, canonicalization is a remote
// `realpath --` through `RemoteOps.exec` (the resource-view provider's
// discipline), and the result must stay inside the live cwd or a committed
// snapshot root — the same containment the ops gate (`mapPath`) enforces
// downstream, checked here first so a symlink escape or an ambiguous
// skill-relative reference fails before any byte is read. Local mode never
// calls this: `read.ts` only resolves when `remoteEnabled()`.

function normPosix(p: string): string {
  return path.posix.normalize(p);
}

function joinPosix(...parts: string[]): string {
  return normPosix(path.posix.join(...parts));
}

/** `p` is `root` itself or strictly under it — a separator boundary, never a string prefix. */
function isWithinPosix(root: string, p: string): boolean {
  const relative = path.posix.relative(normPosix(root), normPosix(p));
  if (relative === "") return true;
  if (path.posix.isAbsolute(relative)) return false;
  return relative !== ".." && !relative.startsWith("../");
}

function errorCode(err: unknown): string | undefined {
  if (typeof err === "object" && err !== null && "code" in err) {
    const code = (err as { code?: unknown }).code;
    return typeof code === "string" ? code : undefined;
  }
  return undefined;
}

function shellQuote(p: string): string {
  return `'${p.replace(/'/g, `'\\''`)}'`;
}

async function execText(ops: RemoteOps, command: string, cwd: string, signal?: AbortSignal): Promise<string> {
  const chunks: string[] = [];
  const result = await ops.exec({
    command,
    cwd,
    ...(signal !== undefined ? { signal } : {}),
    onData: (b: Buffer) => chunks.push(b.toString("utf8")),
  });
  if (result.exitCode !== 0) {
    throw new Error(`remote exec failed (exit ${result.exitCode}): ${command}`);
  }
  return chunks.join("");
}

/**
 * The committed snapshot for exactly `ops.host` at `liveCwd`, fail-closed
 * (mirroring `committedSnapshotFor` in lib/remote-config.ts): a missing or
 * throwing provider, an error snapshot, or a snapshot whose host/cwd/key
 * does not match commits nothing — callers see no skill candidates and no
 * snapshot roots, never a stale or foreign host's discovery.
 */
function committedSnapshot(ops: RemoteOps, liveCwd: string): RemoteResourceSnapshot | undefined {
  try {
    const snapshot = getRemoteResourceSnapshot();
    if (!snapshot || snapshot.error) return undefined;
    if (!isRemoteResourceSnapshotFor(snapshot, ops.host, liveCwd)) return undefined;
    return snapshot;
  } catch {
    return undefined;
  }
}

/**
 * Read one file as UTF-8 through the ambient host's tunnel, or `undefined`
 * (a provider decline) when remote mode has no usable ops. Never a local
 * read: span providers use this in remote mode so a remote absolute path
 * cannot silently serve host A's bytes. Returns `undefined` locally too —
 * callers fall back to the local read only when `remoteEnabled()` is false.
 */
export async function remoteReadTextFile(path: string): Promise<string | undefined> {
  if (!remoteEnabled()) return undefined;
  try {
    const ops = remoteOps();
    if (ops === undefined) return undefined;
    return (await ops.readFile(path)).toString("utf-8");
  } catch {
    return undefined;
  }
}

async function remoteHome(ops: RemoteOps, liveCwd: string, signal?: AbortSignal): Promise<string> {
  const home = normPosix((await execText(ops, `printf '%s' "$HOME"`, liveCwd, signal)).trim());
  if (!path.posix.isAbsolute(home)) {
    throw new Error(`remote home is not an absolute path: ${JSON.stringify(home)}`);
  }
  return home;
}

/** Remote `realpath --` (the resource-view provider's canonicalization), parsed from one line. */
async function realpathRemote(ops: RemoteOps, liveCwd: string, p: string, signal?: AbortSignal): Promise<string> {
  const output = await execText(ops, `realpath -- ${shellQuote(p)}`, liveCwd, signal);
  const canonical = output.split(/\r?\n/).find((line) => line.trim() !== "")?.trim() ?? "";
  if (!path.posix.isAbsolute(canonical)) {
    throw new Error(`remote realpath returned a non-absolute path for ${JSON.stringify(p)}: ${JSON.stringify(output)}`);
  }
  return normPosix(canonical);
}

/** Existence through the remote `stat` op; only `not_found` is absence — every other error is loud. */
async function existsRemote(ops: RemoteOps, p: string): Promise<boolean> {
  try {
    await ops.stat(p);
    return true;
  } catch (err) {
    if (errorCode(err) === "not_found") return false;
    throw err;
  }
}

/** Canonicalize `target` remotely and require the canonical path to stay inside one of `bases`. */
async function canonicalizeRemote(
  ops: RemoteOps,
  liveCwd: string,
  target: string,
  bases: readonly string[],
  label: string,
  signal?: AbortSignal,
): Promise<string> {
  const canonical = await realpathRemote(ops, liveCwd, target, signal);
  if (!bases.some((base) => isWithinPosix(base, canonical))) {
    throw new Error(
      `${label}: canonical path ${JSON.stringify(canonical)} for ${JSON.stringify(target)} escapes the live cwd and committed snapshot roots`,
    );
  }
  return canonical;
}

/**
 * Resolve a model-supplied `read` target to the one absolute REMOTE path the
 * file layer may serve, or throw — no local fallback, ever.
 *
 * `cwd` is the target's LIVE cwd (the caller fetches it from `RemoteOps.cwd()`).
 * A leading `@` (pi's file-mention prefix) is stripped, then `~`/`~/` expand
 * against the REMOTE home. Absolute paths are taken as-is after an existence
 * check; relative paths try the live cwd first, then exactly one discovered
 * skill baseDir from the committed snapshot (global-local skills are never
 * candidates: their paths are local exceptions). More than one skill hit is
 * ambiguous. Every accepted path is canonicalized remotely and must stay
 * inside the live cwd or a committed snapshot root, so a symlink that points
 * out of the virtual view fails before any byte is read.
 */
export async function resolveRemoteReadPath(file: string, cwd: string, host?: string, signal?: AbortSignal): Promise<string> {
  return withHost(host ?? activeHost(), async () => {
    if (file.includes("\0")) throw new Error(`read path contains a null byte: ${JSON.stringify(file)}`);
    const ops = remoteOps();
    if (ops === undefined) {
      throw new Error("resolveRemoteReadPath called outside remote mode");
    }
    if (!path.posix.isAbsolute(cwd)) {
      throw new Error(`live cwd is not an absolute path: ${JSON.stringify(cwd)}`);
    }
    const liveCwd = normPosix(cwd);
    const label = `remote host ${JSON.stringify(ops.host)}: read path ${JSON.stringify(file)}`;
    const snapshot = committedSnapshot(ops, liveCwd);
    const allowedRoots = (snapshot?.remoteAllowedRoots ?? []).map(normPosix).filter((root) => path.posix.isAbsolute(root));
    const bases = [liveCwd, ...allowedRoots];
    const rest = file.startsWith("@") ? file.slice(1) : file;
    if (rest === "") throw new Error(`${label} is empty after stripping the '@' prefix`);
    if (rest === "~" || rest.startsWith("~/")) {
      const home = await remoteHome(ops, liveCwd, signal);
      const target = rest === "~" ? home : joinPosix(home, rest.slice(2));
      if (!(await existsRemote(ops, target))) throw new Error(`${label} not found: ${JSON.stringify(target)}`);
      return canonicalizeRemote(ops, liveCwd, target, bases, label, signal);
    }
    if (path.posix.isAbsolute(rest)) {
      const target = normPosix(rest);
      if (!(await existsRemote(ops, target))) throw new Error(`${label} not found: ${JSON.stringify(target)}`);
      return canonicalizeRemote(ops, liveCwd, target, bases, label, signal);
    }
    const liveCandidate = joinPosix(liveCwd, rest);
    if (isWithinPosix(liveCwd, liveCandidate) && (await existsRemote(ops, liveCandidate))) {
      return canonicalizeRemote(ops, liveCwd, liveCandidate, bases, label, signal);
    }
    const candidateBaseDirs = [
      ...new Set(
        (snapshot?.skills ?? [])
          .filter((skill) => allowedRoots.some((root) => isWithinPosix(root, skill.filePath)))
          .map((skill) => normPosix(skill.baseDir))
          .filter((baseDir) => path.posix.isAbsolute(baseDir)),
      ),
    ];
    const hits: string[] = [];
    for (const baseDir of candidateBaseDirs) {
      const candidate = joinPosix(baseDir, rest);
      if (isWithinPosix(baseDir, candidate) && (await existsRemote(ops, candidate))) hits.push(candidate);
    }
    if (hits.length > 1) {
      throw new Error(`${label} is ambiguous: it exists under ${hits.length} discovered skill baseDirs (${hits.join(", ")})`);
    }
    if (hits.length === 1) {
      return canonicalizeRemote(ops, liveCwd, hits[0]!, [...bases, ...candidateBaseDirs], label, signal);
    }
    throw new Error(`${label} not found under the live cwd or any discovered skill baseDir`);
  });
}

/** The store key for `path` (Review Focus 6): `host::path` in remote mode, `path` locally. */
export function fileKey(path: string): string {
  const host = activeHost();
  return remoteEnabled() && host !== undefined ? `${host}::${path}` : path;
}

/** The inverse of `fileKey` for a stored path that feeds file I/O back. Decoding
 * is unconditional: a stored `host::path` key must shed its prefix whatever
 * the ambient environment is (a cut intent replayed by a local-environment
 * edit still names its host), and local keys never carry a prefix. In remote
 * mode a plain absolute path passes through untouched — the strip only matches
 * a `<host>::` prefix immediately before a `/`, so a filename that merely
 * contains `::` is never shortened.
 */
export function unfileKey(path: string): string {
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
