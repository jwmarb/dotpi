# Plan: launch script-form pi via the runtime on Windows

**Goal:** make the harness loop spawn script-form pi on Windows. `piExecutable()`
(`agent/extensions/lib/runtime.ts:46`) returns the entry script (`process.argv[1]`,
e.g. `…\dist\bundle\cli.js`) for the SCRIPT form of pi; on Windows
`child_process.spawn("…cli.js")` fails — CreateProcess cannot exec a `.js` (shebang
ignored) → libuv `EFTYPE` (-4028, "file type could not be determined") → Node throws
synchronously inside `defaultSpawn`'s Promise executor → error "spawn EFTYPE" →
notify at `agent/extensions/harness-loop.ts:63`.

**Evidence:** the user's pi is `node.exe "C:\Users\diept\.bun\install\global\node_modules\@earendil-works\pi-coding-agent\dist\bundle\cli.js"`.
`node -e "try{require('child_process').spawn('C:/Users/diept/AppData/Local/Temp/t.js')}catch(e){console.log(e.message, e.code)}"`
→ `"spawn EFTYPE" EFTYPE`. Compiled Pi-Bolt (argv[1] contains `$bunfs`/`~BUN`/`%7EBUN`)
is unaffected (returns `process.execPath`). POSIX script form works via shebang.

**Assumptions:**
1. "Script form on Windows" = `!isCompiledEntry(originalEntry())` and `platform === "win32"`
   and an entry exists; the launch program is the current `process.execPath` (node.exe or
   bun.exe — whichever runs pi), not a hardcoded `node`. Entry undefined on Windows →
   `{ program: "pi", prefixArgs: [] }` (PATH lookup, current behavior).
2. POSIX script form keeps `program = cli.js`, `prefixArgs = []` (shebang exec) so herdr
   pane-kind detection and `piShimDir` behavior are untouched.
3. The fix stays inside the harness-loop replay/proposer/evaluator call sites in
   `agent/extensions/lib/harness-loop-replay.ts`; other `piExecutable()` consumers
   (`ralph-loop`, kanban, subagent-herdr) keep their current semantics.
4. `SpawnPi` keeps its `(program, args, options)` signature; launch resolution is a
   separate injectable `launch?: PiLaunch` seam so fake-`SpawnPi` suites never depend
   on the host platform's `process.argv[1]`.
5. Three commits — one per step below.

---

## Step 1: `agent/extensions/lib/runtime.ts` — `piLaunch()` + test

Add beside `piExecutable` (line 46):

- `export interface PiLaunch { readonly program: string; readonly prefixArgs: readonly string[] }`
- `export function piLaunch(argv1: string | undefined = originalEntry(), execPath: string = process.execPath, platform: NodeJS.Platform = process.platform): PiLaunch`
- Logic: `isCompiledEntry(argv1)` → `{ program: execPath, prefixArgs: [] }`; else if
  `platform === "win32" && argv1 !== undefined` → `{ program: execPath, prefixArgs: [argv1] }`;
  else → `{ program: argv1 ?? "pi", prefixArgs: [] }`.
- Doc comment states WHY: CreateProcess cannot exec a `.js` entry on Windows (libuv
  EFTYPE); POSIX must stay `spawn(cli.js)` (shebang; herdr process-name contract,
  cf. `piShimDir` docs). Leave `piExecutable()` unchanged.

Test in `agent/extensions/lib/runtime.test.ts` — import `piLaunch` (line 9 area), add
inside the `describe("runtime: compiled (Pi-Bolt) vs script pi")` block (line 11):

```ts
test("piLaunch: compiled is the executable; win32 script runs under execPath; POSIX script stays the entry", () => {
  expect(piLaunch("/$bunfs/root/pi", "/opt/pi-bolt/pi", "win32")).toEqual({ program: "/opt/pi-bolt/pi", prefixArgs: [] });
  expect(piLaunch("C:\\x\\cli.js", "C:\\node\\node.exe", "win32")).toEqual({ program: "C:\\node\\node.exe", prefixArgs: ["C:\\x\\cli.js"] });
  expect(piLaunch("/x/cli.js", "/usr/bin/node", "linux")).toEqual({ program: "/x/cli.js", prefixArgs: [] });
  expect(piLaunch(undefined, "C:\\node\\node.exe", "win32")).toEqual({ program: "pi", prefixArgs: [] });
});
```

Deterministic on every host because `platform` is a parameter.

Verify: `bun test agent/extensions/lib/runtime.test.ts`
Commit: `feat(runtime): add piLaunch for script pi on Windows`

## Step 2: `agent/extensions/lib/harness-loop-replay.ts` — wiring + tests

- Line 58 import: add `piLaunch, type PiLaunch` (drop `piExecutable` only if no longer
  referenced in the file — grep to verify; replace both usages).
- `RunReplayOptions` (~line 526): add `readonly launch?: PiLaunch;`. In `runReplay`
  (line 584): `const launch = options.launch ?? piLaunch();`. Trial spawn (~line 590):
  `options.spawn(launch.program, [...launch.prefixArgs, ...replayArgs(spec, promptPath, options.modelRef, tools)], …)`.
  Judge call (~line 605):
  `options.spawn(launch.program, [...launch.prefixArgs, "-p", "--no-session", "--model", options.modelRef, "--tools", JUDGE_TOOLS.join(","), "--", `@${judgePath}`], …)`.
- `piProposer` options (line 733): add `launch?: PiLaunch`; line 759:
  `const launch = options.launch ?? piLaunch();` then
  `run(launch.program, [...launch.prefixArgs, ...args], …)`.
- `piEvaluator` options (line 810): add `launch?: PiLaunch`; pass `launch: options.launch`
  in its `runReplay(...)` call (~line 816) alongside `{ trials, spawn: run, modelRef }`.
- `defaultSpawn` (line 354): wrap the `spawn(program, [...args], …)` call inside the
  Promise executor in `try { … } catch (err) { resolve({ stdout: "", stderr: err instanceof Error ? err.message : String(err), code: 1, killed: false }); return; }`
  so a synchronous spawn failure (e.g. EFTYPE) fails the trial closed instead of
  rejecting the whole run. `resolve` is in scope; keep the existing
  `child.on("error", () => settle(null))` path.

Tests in `agent/extensions/lib/harness-loop-replay.test.ts`:
- Add a `describe("piLaunch wiring", …)` (or extend the runReplay describe at line 584):
  `runReplay` given `launch: { program: "node", prefixArgs: ["cli.js"] }` and a fake
  `SpawnPi` captures (program, args) for child and judge — child `program === "node"`,
  args equals `["cli.js", ...replayArgs(RP_FIXTURE, promptPath, "m1")]`; judge args
  start `["cli.js", "-p", "--no-session", "--model", "m1", "--tools", "read", …]`
  (adjust slice to the elements listed). Same for
  `piProposer({ spawn, launch: { program: "node", prefixArgs: ["cli.js"] } })`:
  program `"node"`, `args[0] === "cli.js"`, `args[1] === "-p"`, last arg ends
  `proposer_prompt.md`.
- Make existing argv-shape tests platform-independent by passing
  `launch: { program: "pi", prefixArgs: [] }`: the child-argv test (line ~630, asserts
  `childArgs[0] === "-p"` and `toEqual(replayArgs(…))` ~640–641), the judge test
  (line ~650, asserts `judge.slice(0, 6)` ~660), the piProposer prompt-file test
  (line ~758, asserts `captured[0]!.args[0] === "-p"` at 768), and the piEvaluator
  model-ref test (line ~950) if it reads leading args.
- Add one `defaultSpawn` test inside `describe("defaultSpawn")` (line 556):
  `if (process.platform !== "win32") return;` create a temp `x.js`, call
  `defaultSpawn(jsPath, [], { cwd: tmpdir(), env: process.env, timeoutMs: 5_000 })`,
  assert it resolves with `code !== 0`, `killed === false`, non-empty `stderr` —
  not a rejection.

Verify: `bun test agent/extensions/lib/harness-loop-replay.test.ts`, then
`bun test agent/extensions/lib/runtime.test.ts`, then
`bun test scripts/harness-loop.test.ts` (CLI suite injects fakes; must stay green).
Commit: `fix(harness-loop): launch script pi via runtime on Windows`

## Step 3: `agent/extensions/AGENTS.md` — docs

Module table rows: line 43 (`runtime.ts`) — add `piLaunch()` beside `piExecutable()`
in the "Owns · imported by" cell; line 75 (`harness-loop-replay.ts`) — extend the
runReplay/piProposer sentence: the child is spawned via `piLaunch()` (process.execPath
+ entry script on Windows script pi; entry script on POSIX; the executable when compiled).

Verify: `./scripts/check.sh` (whole-repo gate: loads every extension, all typecheck
scopes, all suites).
Commit: `docs(extensions): note piLaunch in runtime and replay rows`

---

**Risks:** a caller injecting a fake `SpawnPi` and asserting exact argv without passing
`launch` would get the real `piLaunch()` on Windows — every argv-shape test must pass
an explicit `launch`. `defaultSpawn` resolving instead of rejecting changes the failure
mode to a recorded failed trial (score 0) — matches the killed/non-zero fail-closed
contract. `piExecutable()` stays the script path on Windows for other consumers
(`ralph-loop` shell strings, kanban panes); those may hit the same EFTYPE if they use
`spawn` directly — outside this card.