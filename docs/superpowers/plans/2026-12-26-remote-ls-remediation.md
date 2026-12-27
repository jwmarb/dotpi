## Goal
Remediate kanban **k10**’s remote-`ls` reviewer findings test-first, add real registered-tool and real-tunnel coverage, correct the documentation, and obtain a fresh independent verification verdict without disturbing unrelated work.

## Assumptions
- `/tmp/planner-42d2-result.md` remains binding for the intentional policy: local config roots → live remote cwd → `localCwd` mapping; remote-home `~` expansion; loud `..` escape errors; loud metadata/transport errors; and no pagination or candidate existence probing.
- Pi 1.11’s as-written-first candidate lookup and retention of leading `@`/Unicode spaces are a known version skew, not a reason to rewrite the existing single-path resolver tests in this remediation. Preserve `remote-config.test.ts`’s `@`/Unicode assertions and document the divergence; full pi 1.11 candidate fidelity is a separate specification decision.
- Add a client-side `RemoteOps.ping(): Promise<void>` for readiness/survival checks. The wire `ping` op already exists; this is not a protocol-version change.
- Use an isolated `remote-config-win32.test.ts` with `node:path`/`process.platform` mocks so win32 behavior is tested deterministically on this Linux host. Because `mock.module` is process-wide, that file must be run separately.
- Do not reset, clean, or recommit existing changes. Do not touch remote-resource-view, async-reminder, settings, pi-blackhole, crashes, subagent-herdr, or other unrelated hunks.
- **Actual defects to fix:** raw limit handling; host/POSIX path mixing; missing `file://` and win32 `~\` handling; POSIX backslash false escapes; multiline cached-home bypass; missing remote-`ls` abort handling; fail-open classified `readdir`; missing fresh-ping and registered-tool e2e coverage; stale documentation.
- **Intentional behavior to preserve:** overlap precedence, remote-home rather than local-home `~`, `..` escape rejection, single-path/no-probe resolver design, loud per-entry errors, bounded large-directory failure, and pi’s abort semantics of rejecting the tool promise without cancelling already-running I/O.

## Plan
1. **Add the regression tests first; do not implement yet.**
   1. `agent/extensions/pi-remote/ls.test.ts` → `describe("formatLsEntries")`:
      - Add `zero and negative limits clamp to one entry`: for `limit` `0` and `-3`, with sorted entries `Alpha`, `beta`, assert text `Alpha\n\n[1 entries limit reached. Use limit=2 for more]` and `details.entryLimitReached === 1`.
      - Add `fractional limits floor before enforcing the entry cap`: with `Alpha`, `beta`, `delta` and `limit: 2.9`, assert `Alpha\nbeta\n\n[2 entries limit reached. Use limit=4 for more]` and `details.entryLimitReached === 2`.
      - Expected pre-fix failure: zero/negative currently return `(empty directory)` with no details; `2.9` currently emits three entries and a `2.9 entries...`/`5.8` notice.
   2. `agent/extensions/lib/remote-config.test.ts` → `describe("resolveLsPath (ls path classification)")`:
      - Add `file URLs decode before ls classification`: assert `file:///srv/a` → `{kind:"remote",path:"/srv/a"}`, `file:///srv/a/sub%20dir` → remote `/srv/a/sub dir`, and `file:///home/joe/pi/.pi` → local `/home/joe/pi/.pi`. Add a malformed-URL case asserting `{kind:"error"}` and a message containing `file URL`.
      - Add POSIX-only `POSIX backslash is a filename character, not an escape separator`: assert `/home/joe/.pi/agent/..\literal` and relative `..\literal` under ctx `/home/joe/.pi/agent` both remain local at `/home/joe/.pi/agent/..\literal`.
      - Add `multiline cached home is rejected instead of mapped`: `resolve("~/settings.json", undefined, "/srv/a", "/home/joe/pi/.pi\n")` must return `kind:"error"` naming the invalid home.
      - Expected pre-fix failures: file URLs are treated as relative paths; the POSIX backslash cases return escape/outside-root errors; the multiline home can be mapped into a remote path instead of rejected.
   3. Create `agent/extensions/lib/remote-config-win32.test.ts`:
      - Before dynamically importing `remote-config.ts`, mock the `node:path` default export to `path.win32` and `process.platform` to `win32`; restore both after the suite.
      - Using the same config/host fixture values as `remote-config.test.ts`, assert `/srv/a/sub` with remote cwd `/srv/a` remains `{kind:"remote",path:"/srv/a/sub"}`, and `~\sub` with remote cwd/home `/srv/a` expands to `/srv/a/sub`.
      - Expected pre-fix failures: win32 normalization turns `/srv/a` into `\srv\a`, which the POSIX containment check misses; `~\sub` is treated as a literal relative filename.
   4. `agent/extensions/pi-remote/env.test.ts` → `ls routing (step 6)` and the `startLs` harness:
      - Widen the captured tool’s `signal` parameter from `undefined` to `AbortSignal | undefined` and let `startLs` accept/pass a signal.
      - Add `remote ls rejects a pre-aborted call before any readdir`: pre-abort an absolute remote call; assert rejection `Operation aborted` and zero new readdir frames.
      - Add `remote ls rejects when aborted while readdir is in flight`: abort after the readdir frame appears, answer the frame later, and assert rejection rather than a normal result.
      - Add `remote ls abort during home lookup forwards cancellation`: with `pingHome:null`, abort while the `$HOME` exec is pending; assert a wire `cancel` for that exec id, no subsequent readdir, and `Operation aborted`.
      - Add `multiline ping home falls back to validated exec home`: bring up with `pingHome:"/home/u\n/home/v"` and `execHome:"/srv/a"`; call `~/sub`; assert one home exec, a readdir for `/srv/a/sub`, and the remote marker in the result.
      - Expected pre-fix failures: remote calls ignore the signal and can resolve; home exec has no forwarded signal/cancel; the multiline absolute cached home skips the fallback and fails or misclassifies.
   5. `agent/extensions/lib/remote-tunnel.test.ts` → `describe("classified readdir")`:
      - Add `malformed classified readdir paths fail closed before I/O`: exercise `undefined`, `null`, `{kind:"bogus",path:"/etc"}`, missing/non-string paths, relative local/remote paths, and a remote path containing CR/LF. Each must reject `unexpected readdir path`; unknown kinds must not read the local path, and invalid remote paths must emit no readdir frame.
      - Extend the clean `bad_request` test with `a fresh ping succeeds after a clean readdir cap error`: count ping frames, call `ops.ping()`, assert one additional ping frame and successful resolution.
      - Expected pre-fix failures: unknown kinds fall through to `localReaddir`; malformed remote paths can emit wire requests; `ops.ping` is not a function.
   6. `agent/extensions/pi-remote/e2e/policy.test.ts`:
      - Add a small registered-extension harness modeled on `better-edit.test.ts`’s stub API: dynamically import `../index.js` with a unique query, capture the actual `ls` definition through `registerTool`, and invoke its `execute` with `{host: PRIMARY}` and a cwd/session-manager context. Do not substitute a hand-built `LsPath`.
      - In the existing remote `.pi`/`agent` test, plant literal `local-A.txt` in the local project `.pi` and `remote-B.txt` in the remote mapped `.pi` (plus corresponding agent markers). Through the **registered `ls` tool**, assert remote absolute/relative calls return `remote-B` and never `local-A`; explicit local `.pi` returns `local-A` and never `remote-B`; include `pathToFileURL(...).href` calls for both namespaces.
      - Retain the `..`/unrelated-ctx rejection and remote-listing snapshot checks, but drive them through the registered tool as well. Expected pre-fix failure: the file-URL calls are misclassified and fail or read the wrong namespace; the old direct `ops.readdir` assertions alone cannot catch this.
   7. `agent/extensions/pi-remote/e2e/serve.test.ts` → the oversized-directory test:
      - After the cap error, small readdir, cwd, and version checks, call `await opsFor(PRIMARY).ping()` and assert it resolves. Expected pre-fix failure: `ops.ping` is absent.
   8. `agent/extensions/pi-remote/e2e/env.test.ts` → test `(ix)`:
      - Add registered-tool assertions for `limit: 0` (one entry, `entryLimitReached:1`) and `limit: 2.9` (two entries, `entryLimitReached:2`) using the existing remote fixture.
      - Expected pre-fix failures: zero produces `(empty directory)` and `2.9` produces three entries/raw fractional details.
2. **Run the pre-fix checks once and record the failures.**
   ```sh
   cd /home/joseph/.pi
   bun test agent/extensions/pi-remote/ls.test.ts
   bun test agent/extensions/lib/remote-config.test.ts
   bun test agent/extensions/lib/remote-config-win32.test.ts
   bun test agent/extensions/pi-remote/env.test.ts
   bun test agent/extensions/lib/remote-tunnel.test.ts
   bash agent/extensions/pi-remote/e2e/run.sh
   ```
   Confirm the failures match step 1. If Docker is unavailable, mark the e2e pre-check `INCONCLUSIVE`; do not convert a self-skip into a pass or a code failure.
3. **Fix formatter fidelity.**
   - `agent/extensions/pi-remote/ls.ts` → `formatLsEntries` line 39: change only the effective-limit calculation to `Math.max(1, Math.floor(limit ?? DEFAULT_LIMIT))`. Leave sorting, metadata handling, truncation, and notices unchanged.
   - Update the module comment to identify the pi 1.10/1.11 clamp/floor behavior.
   - Rerun `bun test agent/extensions/pi-remote/ls.test.ts`; expected: all formatter tests pass.
4. **Fix path classification and cached-home validation.**
   - `agent/extensions/lib/remote-config.ts`:
     - In `isWithin` lines 274–279, use only the host separator for POSIX escape checks. On POSIX, `..\name` is an ordinary filename; on win32, both separator forms may be treated as separators.
     - In `classifyAbsolute` lines 373–382, compute separate host-normalized and `path.posix.normalize` values. Use the host value for local config roots and `mapPath`; use the POSIX value for `isWithinPosix` and the returned remote path. Never feed win32 backslashes into POSIX containment.
     - In `resolveLsPath` lines 412–427, decode valid `file://` inputs with `fileURLToPath` before the absolute-path check; return a loud error for malformed URLs. Recognize `~\` only for the win32 path flavor and join its remainder into the POSIX remote home. Preserve the existing single-leading-`@` and Unicode-space behavior deliberately.
     - Add/export `isValidRemoteHome(value: string | undefined): value is string` here, using the existing rule “absolute POSIX, single line” (`startsWith("/")` and no CR/LF). Use it in the tilde branch so undefined, empty, non-absolute, and multiline homes all fail closed.
   - `agent/extensions/pi-remote/remote-exec.ts` → `isValidRemoteHome` lines 29–32 and `execRemoteHome` line 117: import the shared validator from `remote-config.ts` and remove the duplicate private implementation. Keep `execRemoteHome`’s signature and fallback behavior unchanged.
   - Rerun `bun test agent/extensions/lib/remote-config.test.ts` and `bun test agent/extensions/lib/remote-config-win32.test.ts`; expected: all path tests pass.
5. **Fix remote-`ls` abort and home integration.**
   - `agent/extensions/pi-remote/index.ts` → `registerLs` lines 681–711:
     - Use `isValidRemoteHome(remoteHome)` in the `needsHome` condition instead of checking only `path.posix.isAbsolute`.
     - Pass `signal` as the seventh argument to `execRemoteHome`.
     - Wrap the remote execution in an abort-aware promise race/listener that rejects with exactly `Error("Operation aborted")` on pre-abort or abort, removes the listener in `finally`, and handles late underlying rejections. Check the signal before home lookup, before `ops.readdir`, and after it before formatting.
     - Do not add a wire cancel for `readdir`; the existing protocol has no readdir cancellation. The home exec already supports signal cancellation through `RemoteOps.exec`.
   - Rerun `bun test agent/extensions/pi-remote/env.test.ts`; expected: all new abort/home tests and existing ls routing tests pass.
6. **Fail closed and add the real ping seam.**
   - `agent/extensions/lib/remote-protocol.ts` → `RemoteOps` lines 316–359: add `ping(): Promise<void>` beside `cwd`/`setCwd`.
   - `agent/extensions/lib/remote-tunnel.ts` → `buildOps.readdir` lines 1833–1845: before any I/O, require a non-null object with `kind` exactly `"local"` or `"remote"` and a string absolute path. Require remote paths to be absolute POSIX and reject NUL/CR/LF; require local paths to be host-absolute. Throw `Error("unexpected readdir path")` for every other shape. Preserve the existing strict remote-result validation and direct classified routing—never call `gate`/`mapPath`.
   - In the same file’s `buildOps` return object, implement `ping` with `opFrame(t, {op:"ping"})`; require a result with `protocol === PROTOCOL_VERSION` and `version === AGENT_VERSION`, then return `undefined`. Do not reuse the install ping or infer freshness from state/cwd/exec.
   - Add throwing `ping` stubs to the explicit `RemoteOps` fakes in `agent/extensions/pi-remote/autocomplete.test.ts` and `agent/extensions/pi-remote/remote-exec.test.ts`.
   - Rerun `bun test agent/extensions/lib/remote-tunnel.test.ts agent/extensions/pi-remote/remote-exec.test.ts agent/extensions/pi-remote/autocomplete.test.ts`; expected: all pass, including the fresh-ping and malformed-input tests.
7. **Update only the affected inventories and claims.**
   - `agent/extensions/pi-remote/AGENTS.md` → inventory rows for extension entry/tool registrars/env switch/e2e and the `Classified ls` convention: document clamp/floor, dual path normalization, file URL/win32 tilde handling, shared home validation, abort forwarding, fail-closed classified input, `RemoteOps.ping`, and actual registered-tool policy coverage. Replace stale numeric references with verified symbol references; the current symbols include `switchEnvironment` (`index.ts:742`), `runSelfCheck` (`:459`), `registerSetEnvironment` (`:765`), `registerRemoteEnvCommand` (`:817-818`), registration calls (`:886-887`), `OWNED_HERE` (`:244`), and `OWNED_SEARCH_NAMES` (`:247`). Regenerate any retained line numbers after edits.
   - `agent/extensions/AGENTS.md` → patch only the `pi-remote/`, `remote-protocol.ts`, `remote-config.ts`, and `remote-tunnel.ts` rows for the new interfaces/behavior; preserve every unrelated uncommitted hunk.
   - `agent/extensions/lib/remote-protocol.ts` → `ResultFrame` comment lines 237–241: include `readdir`’s `entries` and cwd results in the inventory; update the `RemoteOps` comment for `ping`.
   - `agent/extensions/pi-remote/rust/src/fs.rs` → file header lines 1–4: add `readdir` to the filesystem-operation inventory.
   - `agent/extensions/pi-remote/e2e/README.md` → lines 87–94: claim a **fresh** `RemoteOps.ping` only after the new call exists, and describe the registered-`ls` local-A/remote-B and file-URL policy tests plus the new limit cases.
   - `README.md` → line 207: change “four Docker sshd hosts on ports 2222–2225” to “five … ports 2222–2226.” Lines 186 and 192 already name `ls`; do not duplicate that edit.
   - Root `AGENTS.md` line 5: re-measure with `agent/cache/pi-shim/pi --version` and update only the stale runtime-version sentence. The reviewer measured Pi **1.11.0 / Pi-Bolt 1.7.3**; preserve the drift warning and do not alter unrelated inventory sections.
   - Do not edit historical plans/specs, remote-resource-view design, async-reminder plans, or unrelated documentation.
8. **Run the post-fix focused gates and real e2e once each.**
   ```sh
   cd /home/joseph/.pi
   bun test agent/extensions/pi-remote/ls.test.ts
   bun test agent/extensions/lib/remote-config.test.ts
   bun test agent/extensions/lib/remote-config-win32.test.ts
   bun test agent/extensions/pi-remote/env.test.ts
   bun test agent/extensions/lib/remote-tunnel.test.ts
   bun test agent/extensions/pi-remote/remote-exec.test.ts agent/extensions/pi-remote/autocomplete.test.ts
   bash agent/extensions/pi-remote/e2e/run.sh
   ```
   Require the new tests to appear and pass in the e2e output. Do not accept a self-skip or the old 69-test claim as execution.
9. **Obtain a fresh verifier verdict after all fixes.**
   - Dispatch a **new verifier subagent with a new run id**; do not resume or reuse sub-19b0. Give it the fixed tree, the reviewer findings, and the recovered sub-237c history.
   - Require one-time, logged checks rather than another repetition loop:
     1. Record `git status --short` and `git diff --name-only`; refresh `/tmp/pi-verify` snapshots from the fixed tree and `cmp` at least `ls.ts`, `remote-config.ts`, `remote-tunnel.ts`, `index.ts`, and the changed e2e tests against the live files. The old tarballs and `run-focused.sh` predate these fixes and omit the new tests.
     2. Verify Docker daemon/image/toolchain availability once. Do not assume a `ralph-verify` image exists.
     3. Run each focused command and touched typecheck once, capturing exact exit codes and full output:
        ```sh
        cd /home/joseph/.pi/agent/extensions && subagent-herdr/node_modules/.bin/tsc -p tsconfig.json
        cd /home/joseph/.pi/agent/extensions/pi-remote && ../subagent-herdr/node_modules/.bin/tsc -p tsconfig.json
        cd /home/joseph/.pi/agent/extensions/pi-better-edit && ../subagent-herdr/node_modules/.bin/tsc -p tsconfig.json
        cd /home/joseph/.pi/agent/extensions/pi-remote/rust && cargo test --offline
        ```
     4. Execute `bash agent/extensions/pi-remote/e2e/run.sh` in the verified environment; require actual `PI_REMOTE_E2E=1` execution and the new test names, not merely the prepared `/tmp/pi-verify/run-e2e.sh`.
     5. Run the grouped/full check once and capture **all** failures, not `run-grouped.sh`’s first 20 lines. Triage every failure individually: missing `/root/.pi` mounts, root-only Rust permission assertions, and unrelated pre-existing suites must be named separately rather than hand-waved. Run container Rust as a non-root user where possible; otherwise report the two root-environment failures explicitly.
     6. Run `./scripts/check.sh` once if the environment supports it, plus `git diff --check` and `git status --short`; compare any failures with the pre-change baseline.
   - The fresh verifier must emit exactly one `<verdict>` containing `PASS`, `FAIL`, or `INCONCLUSIVE`, the commands/exit codes/counts, uncovered checks, and the disposition of every grouped/container failure. It must state that sub-19b0 aborted without a verdict and must not claim that verifier passed. Missing e2e or untriaged required checks means `INCONCLUSIVE`, not `PASS`.

## New Files
- `agent/extensions/lib/remote-config-win32.test.ts` — isolated win32 path-policy regression suite using process-wide mocks; run separately.

## Verification
The implementation is not complete until the focused tests and touched typechecks pass, the real e2e harness executes the new registered-`ls`/fresh-ping/limit cases, all grouped/container failures are triaged, and a fresh verifier emits an honest verdict. The old evidence—228/0 remote-focused tests, host Rust 52/52, and the prior 69/0 e2e observation—is baseline only, not a substitute for these checks.

## Risks
- Path-flavor fixes can alter local/remote overlap decisions; the marker and file-URL e2e cases must prove no local leakage.
- Abort races can leave an underlying readdir request in flight; late frames/rejections must not produce an unhandled error or a normal result after abort.
- Adding `RemoteOps.ping` requires every explicit fake to be updated; typecheck is required to catch missed implementations.
- Docker availability, root-user permission tests, and container `/root/.pi` assumptions can make runtime verification inconclusive; never convert those environment failures into a code pass.
- Large directories still fail cleanly with `bad_request` and have no pagination; pi 1.11 candidate fallback remains a separate specification decision.
