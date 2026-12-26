# Automatic WSL musl builds on Windows Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Automatically provision and build the pi-remote musl agent in the default WSL distribution on Windows while preserving the existing lazy, shared, push-based install flow.

**Architecture:** Add a pi-package-free `remote-wsl.ts` helper for WSL detection, Windows-path validation, prerequisite provisioning, and build execution. `remote-tunnel.ts` selects that helper only for a required Windows build; the existing freshness check, shared build promise, artifact destination, and SSH push remain outside the helper.

**Tech Stack:** TypeScript, Bun tests, Node `child_process`/`fs`, `wsl.exe`, Debian `apt-get`, rustup, and Cargo.

**Spec:** `docs/superpowers/specs/2026-12-23-pi-remote-wsl-design.md`

## Global Constraints

- Preserve the fresh-artifact short circuit, lazy-build trigger, shared build promise, and remote push flow.
- Preserve non-Windows behavior and remote SSH push/protocol code.
- Support apt-based Debian/WSL initially; unsupported distributions fail clearly.
- Use the default WSL distribution, root apt through `wsl.exe -u root`, rustup stable plus `x86_64-unknown-linux-musl`, and the Windows crate path with `wsl.exe --cd` (WSL maps it to `/mnt/c`).
- Set `WSL_UTF8=1` on every WSL invocation. Live probes showed that WSL's own `--list --verbose` output is UTF-16LE without it; exec-command output is UTF-8.
- Use fixed shell scripts and Windows `--cd`; do not rely on positional shell arguments through `wsl.exe`. Live probes showed `--cd` rejects `/mnt/c/...` but accepts `C:\...`, including paths with spaces.
- To match the selected system-package approach, apt installs missing `rustup`, `build-essential`, and/or `musl-tools`; rustup stable supplies Cargo and the musl target. Do not install apt Cargo alongside rustup (Debian declares them conflicting).
- Place the result at the existing `deps.binFile` contract; never stream the binary through the UTF-8 `runTool` collector.
- Do not install or detect WSL when the artifact is fresh.
- Only an actually unavailable WSL may fall through to the existing local build/error path. Detection, provisioning, and build failures after WSL selection must be loud.
- Unit tests use injected process effects; live WSL verification is separate.
- Do not commit automatically; leave the implementation for review.

## Review Focus

1. A fresh artifact with a remote version mismatch must not invoke WSL, apt, or rustup; the existing push must still occur.
2. Windows drive-letter paths and spaces must survive `--cd`; relative and UNC paths must fail deterministically before spawning.
3. Missing WSL may fall back, but a present-but-broken WSL, missing default distro, unsupported distro, apt failure, malformed output, or timeout must not silently run the known-broken Windows build.
4. Only missing prerequisites may be installed, using root/noninteractive apt; a failed installation must prevent build and push.
5. Binary bytes must survive artifact copying and SSH push, parallel hosts must share one build, and a failed build must not poison the next attempt.
6. WSL detection output must remain readable; every WSL invocation must carry `WSL_UTF8=1`.

## Task 1: Add the isolated WSL build helper

**Files:**
- Create: `agent/extensions/lib/remote-wsl.ts`
- Create: `agent/extensions/lib/remote-wsl.test.ts`
- Modify: `agent/extensions/AGENTS.md` → `## lib/ — module → consumers` table

**Interfaces:**

```ts
export interface WslRunResult { stdout: string; stderr: string; code: number }
export interface WslRunOptions { timeoutMs: number; env: Record<string, string> }
export type WslRun = (command: string, args: string[], options: WslRunOptions) => Promise<WslRunResult>;
export interface WslBuildOptions { rustDir: string; targetTriple: string; run: WslRun; buildTimeoutMs: number }
export type WslBuildOutcome = "built" | "unavailable";
export const WSL_DETECT_TIMEOUT_MS = 30_000;
export const WSL_PROVISION_TIMEOUT_MS = 600_000;
export function windowsPathForWslCd(file: string): string;
export function parseDefaultWslDistro(output: string): string | undefined;
export function buildInDefaultWsl(options: WslBuildOptions): Promise<WslBuildOutcome>;
```

`binFile` deliberately does not enter this API. The tunnel retains ownership of the Windows artifact path and final copy to `deps.binFile`.

- [ ] **Step 1: Write failing helper tests.** Use a scripted `run` fake recording `{command, args, options}`; do not invoke real WSL. Cover:
  - `windowsPathForWslCd` accepts `C:\Users\diept\.pi` and `D:/work space/pi`, preserving the Windows path, and rejects relative/UNC paths.
  - `parseDefaultWslDistro` reads a CRLF verbose fixture with `* Debian GNU/Linux Running 2` and returns `undefined` without `*`.
  - All prerequisites missing: apt receives exactly missing `rustup`, `build-essential`, and `musl-tools`; every apt call has `-u root`, no `sudo`, and noninteractive settings; rustup stable and musl target are installed only as missing; build uses Windows `--cd`; result is `"built"`.
  - All prerequisites present: no apt, toolchain-install, or target-add command; build occurs once.
  - Initial `ENOENT` and explicit optional-component/not-enabled output return `"unavailable"` with no later commands.
  - Other nonzero detection exits, malformed output, no default row, and timeout reject with `WSL detection failed`.
  - Unsupported `/etc/os-release` rejects before apt/rustup.
  - apt, rustup, and Cargo nonzero exits reject with the corresponding `WSL ... failed` prefix and captured stderr; no later command runs.
  - Every fake invocation asserts `env.WSL_UTF8 === "1"`.
- [ ] **Step 2: Prove red.** Run `bun test agent/extensions/lib/remote-wsl.test.ts`. Expected: FAIL because the helper/exports do not exist.
- [ ] **Step 3: Implement `remote-wsl.ts`.**
  - `windowsPathForWslCd` accepts only absolute drive-letter paths and returns them unchanged for `--cd`.
  - Detect with exactly `wsl.exe --list --verbose`, `WSL_DETECT_TIMEOUT_MS`, and `WSL_UTF8=1`; only defined unavailable cases return `"unavailable"`.
  - Read `/etc/os-release` through `wsl.exe -d <distro> -- cat /etc/os-release`; reject unsupported distributions before provisioning.
  - Use a fixed user-shell probe for rustup, C compiler (`cc`/`gcc`), and musl linker (`musl-gcc`/`x86_64-linux-musl-gcc`). A nonzero/malformed probe is an error, not a missing-package result.
  - For missing packages, run root `apt-get update`, then root noninteractive `apt-get install -y --no-install-recommends <missing-packages>`. Map missing rustup to `rustup`, missing C compiler to `build-essential`, and missing musl linker to `musl-tools`.
  - Check `rustup toolchain list` and `rustup target list --installed --toolchain stable`; install stable and the target only when absent. Do not use apt Cargo.
  - Build with `wsl.exe -d <distro> --cd <windowsPathForWslCd(rustDir)> -- bash -c <fixed-script>`. The script sources `$HOME/.cargo/env` when present, selects the available musl linker, exports `CARGO_TARGET_X86_64_UNKNOWN_LINUX_MUSL_LINKER`, and runs `rustup run stable cargo build --release --target <targetTriple>` with `buildTimeoutMs`.
  - Return `"built"` only after zero build exit; throw on every other outcome. Never read the artifact through stdout.
- [ ] **Step 4: Update the module graph documentation.** Add one `remote-wsl.ts` row to the `agent/extensions/AGENTS.md` lib table describing detection, path validation, provisioning, and build execution. Do not edit `module-graph.test.ts`.
- [ ] **Step 5: Prove green.** Run `bun test agent/extensions/lib/remote-wsl.test.ts` and `bun test agent/extensions/lib/module-graph.test.ts`. Expected: both PASS.

## Task 2: Wire WSL into the existing shared build

**Files:**
- Modify: `agent/extensions/lib/remote-tunnel.ts` → `TunnelDeps`, `DEFAULT_DEPS`, `setTunnelDepsForTesting`, and `runSharedBuild`
- Modify: `agent/extensions/lib/remote-tunnel.test.ts` → `makeEnv` and `describe("install flow")`

**Interfaces and selection:**

```ts
// TunnelDeps
wslBuild?: (options: WslBuildOptions) => Promise<WslBuildOutcome>;

// DEFAULT_DEPS
wslBuild: process.platform === "win32" ? buildInDefaultWsl : undefined;
```

In `setTunnelDepsForTesting`, clear `wslBuild` unless a test explicitly supplies it. In `runSharedBuild`, before local Cargo, call `deps.wslBuild` with the declared options and a `run` callback that forwards both `timeoutMs` and `env` to `runTool`; the helper supplies `WSL_UTF8=1`.

- `"built"`: use the existing Windows `artifact` path, `existsSync`, `mkdirSync`, and `copyFileSync` to copy to `deps.binFile`, then return. Missing artifact throws `WSL build exited 0 but produced no pi-remote-agent`; do not try local Cargo.
- `"unavailable"`: fall through to unchanged local Cargo.
- Any rejection: propagate; do not fall through.

Do not change `buildIfStale`, `buildPromise`, `ensureRemoteBinary`, `REMOTE_BINARY`, `pushCommandFor`, or SSH push.

- [ ] **Step 1: Write failing tunnel tests.** Extend `makeEnv` with an optional `wslBuild` fake. Cover:
  - Stale build with two hosts: hold the fake open until both join, write binary bytes `[0x7f,0x45,0x4c,0x46,0x00,0xff,0x80]` to the target artifact, return `"built"`; assert one WSL call, exact options including `WSL_UTF8=1`, identical bytes at `binFile` and SSH stdin, and both hosts ready.
  - Fresh artifact never calls WSL; version-mismatch-then-match still pushes `PREBUILT-BIN`.
  - Explicit `"unavailable"` uses local Cargo once and becomes ready.
  - Rejected WSL build is loud, prevents Cargo/push, and is retryable on a subsequent install.
  - Zero-exit WSL build without artifact fails without Cargo fallback or push.
- [ ] **Step 2: Prove red.** Run `bun test agent/extensions/lib/remote-tunnel.test.ts`. Expected: FAIL because the fake WSL dependency is not called and local Cargo runs instead.
- [ ] **Step 3: Implement the branch and test-only dependency reset exactly as declared.** Leave local Cargo and push/protocol statements unchanged.
- [ ] **Step 4: Prove green.** Run `bun test agent/extensions/lib/remote-tunnel.test.ts`. Expected: PASS, including all pre-existing fake-Cargo tests.

## Task 3: Update pi-remote documentation

**Files:** Modify `agent/extensions/pi-remote/AGENTS.md`.

- [ ] **Step 1:** Replace the Windows “no cargo, no musl linker” remedy with the implemented lazy default-distro detection, root/noninteractive apt for only missing packages, rustup stable plus musl target, Windows `--cd`/`/mnt/c` behavior, unchanged `bin/pi-remote-agent` destination, unavailable-WSL fallback, and loud selected-WSL failures.
- [ ] **Step 2:** Retain the existing Linux rustup `PATH` instructions as a separate case; do not change protocol, push, or Rust-agent semantics.
- [ ] **Step 3:** Run `grep -n "wsl.exe\\|WSL_UTF8\\|--cd" agent/extensions/pi-remote/AGENTS.md` and `bun test agent/extensions/lib/module-graph.test.ts`. Expected: documentation is present and graph test passes.

## Verification

From the repository root after implementation:

```bash
bun test agent/extensions/lib/remote-wsl.test.ts
bun test agent/extensions/lib/remote-tunnel.test.ts
bun test agent/extensions/lib/module-graph.test.ts
bun test agent/extensions/lib/
(cd agent/extensions && subagent-herdr/node_modules/.bin/tsc -p tsconfig.json)
```

Run `./scripts/check.sh` if the Windows host supports it; the repository documents known Windows load-gate limitations, so report any such failures by name rather than claiming a green full gate.

**Live Windows/WSL verification:** back up the local `bin/pi-remote-agent` and corresponding WSL target artifact, force a stale build through the normal pi-remote flow without manually running Cargo, and use a disposable remote host where possible. Confirm:

1. Default Debian is detected; missing packages and rustup stable/musl target are installed only as needed.
2. The produced file is x86-64 ELF and the Windows `bin/pi-remote-agent` is byte-identical to the WSL target artifact (`cmp` exit 0).
3. The existing push installs the expected version on the disposable host and one routed remote command succeeds.
4. Restore backed-up artifacts/configuration afterward. Report any live step that cannot be completed rather than claiming verification.

Do not use `agent/extensions/pi-remote/e2e/run.sh` alone: its host-Cargo build can bypass the behavior under test.

## Risks

- `runTool` timeout kills the Windows child, not necessarily every process inside WSL; timeout tests must assert loud failure/no push and must not claim distro-wide cancellation.
- apt and rustup require network access and make real system/user changes; they must remain trigger-only on a stale build.
- `/mnt/c` availability and drive-letter paths are required; unsupported paths fail loudly.
- The unpinned rustup stable toolchain can change; live verification must confirm it builds the musl target.
