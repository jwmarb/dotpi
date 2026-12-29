---
name: making-enforcements
description: Use when asked to create, change, validate, debug, or remove a runtime pi enforcement rule that blocks bash, powershell, or on_halt commands, including service lifecycle guards, command allowlists, or command-shape false positives.
---

# Making enforcement rules

Runtime enforcement rules are self-contained TypeScript modules checked before
`bash`, `powershell`, or `on_halt` commands run. A rule blocks by returning a
`block` verdict; it never rewrites the command.

## Scope and who may install

- Global rules live in `<agentDir>/enforcements/<id>.ts` (usually
  `~/.pi/agent/enforcements/`). Project rules live in
  `<cwd>/.pi/agent/enforcements/<id>.ts`.
- Only the orchestrator has the `enforcement` tool. Subagents must return the
  draft source plus the exact tool calls to run, and must never hand-edit rule
  files or generated skills.
- Project scope requires project trust **and** a trust-requiring project resource such as
  `.pi/settings.json` (even `{}` is enough to trigger the trust prompt). If the
  trust gate is closed, project `upsert`/`enable`/`disable`/`remove` refuse.
  Do not fabricate trust or settings; use global scope instead.
- Global wins same-id collisions: a project rule with the same `id` as a
  global rule is shadowed, ignored, and gets no generated skill.
- Generated skills under `generated-skills/<id>/SKILL.md` are synced
  automatically by `upsert`/`enable`/`disable`/`remove`. Never hand-edit them.

## Workflow

1. State the blocked and allowed command shapes before drafting.
2. Call `{"op": "list"}`. Preserve unrelated rules: `upsert` writes only
   `<id>.ts`; never rewrite, disable, or delete other rules to make room.
3. Choose an `id` matching `^[a-z][a-z0-9_-]{0,63}$`. The filename must be
   `<id>.ts` and `enforcement.id` must equal `id` exactly.
4. Draft one self-contained module (contract below). No runtime imports.
5. Install with the orchestrator-only `enforcement` tool:

   ```json
   {"op": "upsert", "scope": "global", "id": "<id>", "code": "<full module source>"}
   ```

   `scope` defaults to `global`. `upsert` validates **before** writing, so a
   rejected source leaves any existing rule untouched. Project scope requires
   trust (see above).
6. Dry-run a block/allow/false-positive matrix with `op: "test"` and `id`:

   ```json
   {"op": "test", "id": "<id>", "toolName": "bash", "command": "<command to check>"}
   ```

   `test` is a dry run only: it never executes the command and never writes a
   rule. Iterate on the draft until every verdict matches. Use `toolName`
   `bash`, `powershell`, or `on_halt` as applicable.
7. Confirm with `{"op": "list"}`. Use `enable`/`disable`/`remove` with
   `id` (and `scope` when not global) only when the user asks for a toggle or
   removal.

There is no `enforcement_validate` or `enforcement_install` op. The only ops
are `list`, `upsert`, `enable`, `disable`, `remove`, and `test`.

## Module contract

Export exactly two things:

```ts
export const enforcement = {
  id: "my-rule",
  name: "Human-readable name",
  description: "What this rule blocks and why.",
  // optional: enabled: boolean (default true)
  // optional: tools: subset of ["bash", "powershell", "on_halt"] (default: all)
  // optional: skill: string (guidance synced into the generated skill)
};

export function check(call, helpers) {
  // return { kind: "allow" } or { kind: "block", reason: "non-empty string" }
}
```

Verdicts are strict: `allow` has only `kind`; `block` has only `kind` and a
non-empty `reason`. Extra keys, missing `reason`, or a thrown value fail
closed. No runtime imports — only `import type` (prefer no imports at all).
`upsert` rejects runtime imports, missing/mismatched `enforcement`, and a
non-function `check`.

`call` fields: `toolName` (`"bash" | "powershell" | "on_halt"`), `command`
(string), `cwd` (string), `host` (optional string), `isSubagent` (boolean),
`runId` (optional string), `agent` (optional string).

`helpers` passed to `check(call, helpers)`:

| Helper | Signature / meaning |
|---|---|
| `tokenize` | `(command) => Token[][] \| null`. Segments split on `&&`, `\|\|`, `;`, `\|`, `&`, newline, outside quotes. `null` means unbalanced quoting. |
| `commandWord` | `(tokens, options?) => { word, at }`. First non-assignment, non-wrapper token. `options.wrappers` / `options.isNoise` are `Set<string>` to skip. |
| `HEREDOC` | Regex matching `<<EOF`-style heredoc markers. `tokenize` still returns body segments; callers must apply the cutoff themselves (`checkPrePost` does so only internally). |
| `ASSIGNMENT` | Regex matching a leading `FOO=bar` assignment prefix. |
| `basename` | `(text) => string`. Final `/`- or `\`-separated component. |
| `checkPrePost` | `(command, opts) => verdict`. See below. |

`checkPrePost(command, opts)` requires every `target` segment to have a `pre`
segment and a `post` segment. `opts`: `target`, `pre`, `post` — each
`(segment, rawSegment) => boolean`; `reason` (string); `requireOrder`
(default `true`: `pre < target < post`); `requireAnd` (default `true`: every
joiner between `pre`, `target`, and `post` must be exactly `&&`);
`onUnbalanced` (`"allow" | "block"`, default `"allow"`).

## Safe command-shape checks

- Work on tokenized segments. Use `commandWord` and `basename` to identify
  the executable. Never use raw `command.includes(...)`: it matches prose,
  arguments, and quoted text.
- Skip help/version flags: if a segment contains `--help`, `-h`, or
  `--version`, it is not an execution.
- Exclude only non-executing display commands (`echo`, `printf`, `grep`, `cat`, `ls`, `test`). Commands such as `find -exec`, `awk system`, `sed e`, and `rg --pre` can execute their arguments; analyze those forms recursively or conservatively block them rather than excluding the whole command word.
- Use `checkPrePost` with `onUnbalanced: "block"` for strict `&&` ordering.
  This fails closed on unbalanced quoting instead of guessing at the bytes.
- Skip leading assignments and wrappers (`sudo`, `env`, `nice`, `nohup`,
  `time`) via `commandWord`'s `wrappers` option, and compare with `basename`
  so `/opt/bin/tool` and `tool` match.
  Wrapper options are not skipped by `commandWord` (for example `sudo -E` or `sudo -S`); the example intentionally fails closed on them. Handle their arguments explicitly in a production rule, or document that fail-closed behavior and test it.

## Service stop / restart forms

Placeholders: `<service>` and `<command>`; the worked example below is inference-specific.

Canonical form:

```sh
sudo systemctl stop my-service.service && <command> && sudo systemctl start my-service.service
```

Failure-safe form:

```sh
sudo systemctl stop my-service.service && trap 'sudo systemctl start my-service.service' EXIT && <command>
```

Accept both forms unless the user explicitly requires failure-safe-only; in that case require the trap form.

Why the trap form is failure-safe: `&&` before `trap` means the trap is only installed after `stop` succeeds — if `stop` fails, the chain stops, no trap is installed, and the target command never runs. The `EXIT` trap then runs on shell exit regardless of the target command's exit code, so a non-zero exit still restarts the service, where `&& start` would be skipped.

Reject bare `;` and `||` between stop, restart/trap, and target command: a stop failure must prevent execution. `;` runs the target command even when `stop` fails, and `||` runs it when `stop` fails. Only `&&` chains are acceptable.

Trap-segment pattern: accept the trap form only when there is exactly one target-command segment and a `checkPrePost` call with `target` = the trap segment, `pre` = stop, `post` = target command, `requireOrder`/`requireAnd` defaulting to `true`, and `onUnbalanced: "block"`.


## Worked example: stop an inference engine around a benchmark

Substitute your own service, target command, rule id, and `skill` text.


```ts
export const enforcement = {
  id: "stop-inference-engine",
  name: "Stop inference engine for benchmarks",
  description: "Stop inference-engine.service before python3 benchmark.py and restart it afterward in the same command.",
  tools: ["bash", "on_halt"],
  skill: `Run python3 benchmark.py only with inference-engine.service stopped and restarted in the same shell command. Allowed:
- sudo systemctl stop inference-engine.service && python3 benchmark.py && sudo systemctl start inference-engine.service
- sudo systemctl stop inference-engine.service && trap 'sudo systemctl start inference-engine.service' EXIT && python3 benchmark.py
Do not run python3 benchmark.py without stopping first, and do not leave the service stopped. Use && only; never ; or || between stop, restart/trap, and benchmark.`,
};

export function check(call, helpers) {
  const wrappers = new Set(["sudo", "env", "nice", "nohup", "time"]);
  const displayCommands = new Set(["echo", "printf", "grep", "cat", "ls", "test"]);
  const shellCommands = new Set(["sh", "bash", "dash", "zsh", "fish"]);

  const isServiceSegment = (seg, action) => {
    const texts = seg.map((t) => t.text);
    if (texts.includes("--help") || texts.includes("-h") || texts.includes("--version")) return false;
    const { word } = helpers.commandWord(seg, { wrappers });
    const command = word ? helpers.basename(word.text).toLowerCase() : "";
    if (command !== "systemctl") return false;
    const names = texts.map((t) => helpers.basename(t).toLowerCase());
    return (names.includes("inference-engine") || names.includes("inference-engine.service")) &&
      texts.includes(action);
  };

  const recurseCommand = (seg) => {
    if (seg.length > 0 && /\s/.test(seg[0].text)) {
      const inner = helpers.tokenize(seg[0].text);
      return inner ? inner.some(isBenchmarkSegment) : false;
    }
    return isBenchmarkSegment(seg);
  };

  const isBenchmarkSegment = (seg) => {
    const texts = seg.map((t) => t.text);
    if (texts.includes("--help") || texts.includes("-h") || texts.includes("--version")) return false;
    const { word, at } = helpers.commandWord(seg, { wrappers });
    const command = word ? helpers.basename(word.text).toLowerCase() : "";
    if (displayCommands.has(command)) return false;
    if (command === "command" && texts.slice(at + 1).some((t) => ["-v", "-V", "-p"].includes(t))) return false;
    if (command === "command") return recurseCommand(seg.slice(at + 1));

    if (command === "find") {
      const execAt = texts.findIndex((t) => ["-exec", "-execdir", "-ok", "-okdir"].includes(t));
      return execAt >= 0 && recurseCommand(seg.slice(execAt + 1));
    }
    if (command === "rg") {
      const preAt = texts.findIndex((t) => t === "--pre");
      if (preAt >= 0) return recurseCommand(seg.slice(preAt + 1));
      return texts.some((t) => t.startsWith("--pre=") && /python3?|benchmark\.py/.test(t));
    }
    if (command === "awk") {
      if (texts.includes("-f")) return true;
      const executes = texts.some((t) => /system\s*\(|\||\bgetline\b/.test(t));
      return executes && texts.some((t) => t.toLowerCase().includes("benchmark.py"));
    }
    if (command === "sed") {
      if (texts.includes("-f")) return true;
      const executes = texts.some((t) => /(^|;)e\s/.test(t) || /e\s*$/.test(t));
      return executes && texts.some((t) => t.toLowerCase().includes("benchmark.py"));
    }
    if (shellCommands.has(command)) {
      const cAt = texts.findIndex((t) => t === "-c");
      if (cAt < 0 || !texts[cAt + 1]) return false;
      const inner = helpers.tokenize(texts[cAt + 1]);
      return inner ? inner.some(isBenchmarkSegment) : false;
    }
    if (command === "xargs") {
      let start = at + 1;
      while (start < seg.length && seg[start].text.startsWith("-")) {
        const option = seg[start].text;
        start++;
        if (["-n", "-I", "-L"].includes(option) && option.length === 2 && start < seg.length) start++;
      }
      return start < seg.length && recurseCommand(seg.slice(start));
    }

    if (command.startsWith("-") && texts.some((t) => t.toLowerCase().includes("benchmark.py"))) return true;
    if (!/^python3?$/.test(command)) return false;
    return seg.slice(at + 1).some((t) => helpers.basename(t.text).toLowerCase() === "benchmark.py");
  };

  const isExitTrapRestart = (seg) => {
    const { word, at } = helpers.commandWord(seg);
    if (!word || helpers.basename(word.text).toLowerCase() !== "trap") return false;
    const commandToken = seg[at + 1];
    const condition = seg[at + 2];
    if (!commandToken || !["EXIT", "0"].includes(condition?.text)) return false;
    const innerSegments = helpers.tokenize(commandToken.text);
    if (!innerSegments) return false;
    return innerSegments.some((inner) => {
      const innerWord = helpers.commandWord(inner, { wrappers }).word;
      if (!innerWord || helpers.basename(innerWord.text).toLowerCase() !== "systemctl") return false;
      const innerTexts = inner.map((t) => t.text);
      const innerNames = innerTexts.map((t) => helpers.basename(t).toLowerCase());
      return (innerNames.includes("inference-engine") || innerNames.includes("inference-engine.service")) &&
        (innerTexts.includes("start") || innerTexts.includes("restart"));
    });
  };

  const standard = helpers.checkPrePost(call.command, {
    target: isBenchmarkSegment,
    pre: (seg) => isServiceSegment(seg, "stop"),
    post: (seg) => isServiceSegment(seg, "start") || isServiceSegment(seg, "restart"),
    reason: "Stop inference-engine.service before python3 benchmark.py and restart it afterward in the same &&-chained command.",
    onUnbalanced: "block",
  });
  if (standard.kind === "allow") return standard;

  // Accept stop && trap '... start ...' EXIT && benchmark, one benchmark only.
  const tokenized = helpers.tokenize(call.command);
  const heredocAt = tokenized?.findIndex((seg) => seg.some((t) => helpers.HEREDOC.test(t.text))) ?? -1;
  const segments = tokenized && heredocAt >= 0 ? tokenized.slice(0, heredocAt) : tokenized;
  const benchmarkCount = segments ? segments.filter(isBenchmarkSegment).length : 0;
  const hasExitTrap = segments ? segments.some(isExitTrapRestart) : false;
  if (hasExitTrap && benchmarkCount === 1) {
    const trapped = helpers.checkPrePost(call.command, {
      target: isExitTrapRestart,
      pre: (seg) => isServiceSegment(seg, "stop"),
      post: isBenchmarkSegment,
      reason: "Install the inference-engine restart as an EXIT trap before the benchmark.",
      onUnbalanced: "block",
    });
    if (trapped.kind === "allow") return trapped;
  }
  return standard;
}
```

Replace placeholder service/command names in your own rule. Do not put real secrets or password-file paths in a rule or its `skill` text.

## Dry-run verification matrix

Worked-example matrix; substitute your own names when testing your rule.

| Command | toolName | Expected |
|---|---|---|
| `python3 benchmark.py` | `bash` | block |
| `sudo systemctl stop inference-engine.service && python3 benchmark.py` | `bash` | block (stop without restart) |
| `sudo systemctl stop inference-engine.service && python3 benchmark.py && sudo systemctl start inference-engine.service` | `bash` | allow |
| `sudo systemctl stop inference-engine.service && trap 'sudo systemctl start inference-engine.service' EXIT && python3 benchmark.py` | `bash` | allow |
| `echo benchmark.py` | `bash` | allow |
| `grep -rn benchmark.py src/` | `bash` | allow |
| `python3 benchmark.py --help` | `bash` | allow |
| `python3 benchmark.py` | `on_halt` | block |
| `sudo systemctl stop inference-engine.service && python3 benchmark.py && sudo systemctl start inference-engine.service` | `on_halt` | allow |
| `sudo systemctl stop inference-engine.service ; python3 benchmark.py ; sudo systemctl start inference-engine.service` | `bash` | block (`;` separator) |
| `echo systemctl stop inference-engine.service && python3 benchmark.py && echo systemctl start inference-engine.service` | `bash` | block (echoed stop/start are not execution) |
| `echo systemctl stop inference-engine.service && echo trap EXIT systemctl start inference-engine.service && python3 benchmark.py` | `bash` | block (echoed trap is not execution) |
| `find . -exec python3 benchmark.py \;` | `bash` | block (`find` executes) |
| `awk 'BEGIN{system("python3 benchmark.py")}'` | `bash` | block (`awk` executes) |
| `sed 'e python3 benchmark.py'` | `bash` | block (`sed` executes) |
| `rg --pre 'python3 benchmark.py' benchmark.py` | `bash` | block (`rg` executes a preprocessor) |
| `find . -name benchmark.py` | `bash` | allow (no execution flag) |
| `awk 'BEGIN{print "benchmark.py"}'` | `bash` | allow (no system call) |
| `git check-ignore agent/enforcements/stop-inference-engine.ts` | `bash` | allow (read-only path mention) |
| `vim benchmark.py` | `bash` | allow (editor, not execution) |
| `sh -c 'python3 benchmark.py'` | `bash` | block (shell executes) |
| `xargs -0 python3 benchmark.py` | `bash` | block (`xargs` executes) |
| `find . -ok python3 benchmark.py \;` | `bash` | block (`find -ok` executes) |
| `sed 's/^/python3 benchmark.py/e'` | `bash` | block (`sed` executes with `e` flag) |
| `awk 'BEGIN{"python3 benchmark.py" | getline}'` | `bash` | block (`awk` pipe executes) |
| `awk -v c="python3 benchmark.py" 'BEGIN{system(c)}'` | `bash` | block (`awk` system executes) |
| `awk -f script.awk` | `bash` | block (script file may execute) |
| `sed -f script.sed` | `bash` | block (script file may execute) |
| `sudo -n systemctl stop inference-engine.service && python3 benchmark.py && sudo -n systemctl start inference-engine.service` | `bash` | block (example fails closed on wrapper options) |
| `sudo systemctl stop inference-engine.service && trap 'sudo systemctl start inference-engine.service' 0 && python3 benchmark.py` | `bash` | allow (POSIX exit trap)

## Common mistakes and rationalization

| Rationalization | Reality | Do instead |
|---|---|---|
| "`command.includes('<target>')` is fast enough." | It causes `echo`/`grep`/`--help` false positives. | Tokenize; use `commandWord`/`basename`; skip help/version and non-executing display commands. |
| "I'll invent `enforcement_validate` / `enforcement_install`." | No such ops exist. | Use `upsert` (validates before writing) and `test` (dry run). |
| "I'll hand-edit the rule file or generated skill." | Only the orchestrator has the tool; generated skills are synced. | Subagents return draft source + exact tool calls. |
| "Skip `upsert` validation / `test` and trust the draft." | `upsert` is the validation gate; `test` is the only verdict check. | `upsert`, then run the full matrix, then `list`. |
| "Omit `onUnbalanced` — quoting is rare." | Default is `"allow"`, letting unbalanced quoting slip through. | Always set `onUnbalanced: "block"`. |
| "Stop without restart is fine; the user will restart later." | The service is left stopped. | Require a `post` start/restart segment or an EXIT trap. |
| "`;` or `||` is close enough to `&&`." | The target command runs even when `stop` fails. | Require `&&` via `checkPrePost` defaults. |
| "A runtime import is harmless." | `upsert` rejects runtime imports. | Self-contained module; only `import type` if any. |
| "The id and filename can differ slightly." | `enforcement.id` must equal the `id` and filename stem. | Match `^[a-z][a-z0-9_-]{0,63}$` everywhere. |
| "Project scope without trust will just work." | The trust gate refuses project writes and loading. | Require trust + a trust-requiring project resource (such as `.pi/settings.json`), or use global. |
| "Reject the `&& start` form, trap-only is safer." | Trap-only rejects a form the user may accept. | Accept both unless failure-safe-only is explicitly required. |

## Red flags

- Raw substring matching, invented ops, hand edits, or skipped `upsert`/`test` validation.
- Missing stop/restart, unsafe separators, runtime imports, or id/trust mismatches.
- Unexamined execution-capable `find`/`sed`/`awk`/`rg` forms or ignored wrapper options.
