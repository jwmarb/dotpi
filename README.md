<h1 align="center">
  .pi ⚙️
</h1>
<p align="center">
  A <strong>dotfiles repository</strong> that <em>collapses a personal pi setup — extensions, subagents, skills, and provider wiring — into one clone</em>.
</p>

<br>
<br>

## What is .pi?

This repo is my `.pi` configuration — the home directory of the [pi](https://www.npmjs.com/package/@earendil-works/pi-coding-agent) coding agent, published the way others publish a dotfiles repo. It lives at `~/.pi`, the directory pi reads for its agent configuration.

It owns everything I tune: local TypeScript extensions that pi auto-loads at startup, a fleet of subagent definitions, a categorized skills library (local skills plus the ones from the [superpowers](https://github.com/obra/superpowers) package), prompt templates, the tokyo-night TUI theme, the default model/provider settings, the LiteLLM provider wiring, and the MCP config. Everything a pi session *generates* — session transcripts, caches, vendored package checkouts, run directories — is gitignored, per the rule written into [.gitignore](.gitignore): if deleting it costs nothing but a re-run, it is ignored.

## Why use .pi?

By default, pi's agent directory mixes configuration with machine state: your extensions, subagents, and skills live beside session transcripts and package caches, and none of it travels. Rebuilding that setup on a new machine means re-registering extensions, re-adding agent definitions, re-wiring the provider, and re-typing gateway keys.

This repo makes the whole setup versioned and portable — clone it, point `~/.pi` at it, drop in a `.env`, and your full personal agent is running. The conventions in [AGENTS.md](AGENTS.md) (parse errors are startup-fatal, one parser per format, widgets must measure, secrets live in exactly one file) keep that configuration safe as it grows.

## Features 🚀

- 🧩 **Local extensions, auto-loaded:** every top-level `agent/extensions/*.ts` ships into every session — a `questionnaire` tool that asks you multiple-choice questions in the TUI, a `/sessions` browser for resuming past work, a `/diff` widget for session changes, a dynamic system prompt built from your discovered inventory, and an update check that runs at most every 4 hours.
- 🤖 **A subagent fleet you can delegate to:** nine specialized definitions (explorer, librarian, oracle, planner, reviewer, spiker, summarizer, verifier, worker), each with its own model, fallback chain, and tool allowlist — read-only by construction where a verdict needs to be independent.
- 🃏 **A skills library with progressive disclosure:** each skill is a `SKILL.md` entry point plus reference docs loaded on demand, filed under a category directory; the slash-only ones never fire mid-task without you. Most are maintained here; the rest come from the [superpowers](https://github.com/obra/superpowers) package, whose always-on bootstrap extension is deliberately left disabled so it does not override the orchestrator prompt.
- 🔁 **Completion loops with verification gates:** `/ralph-loop <goal>` re-prompts the agent until it signs off with a completion tag, and `--verify` can audit that claim with a read-only oracle pass and a Dockerized runtime pass before accepting it.
- 🧑‍🤝‍🧑 **Event-driven delegation:** the `subagent` tool spawns each child in its own herdr tab and ends the turn — the child wakes the parent with a notice when it reports, so you can message a running child mid-flight.
- 🌐 **MCP via pi's built-in extension:** [agent/mcp.json](agent/mcp.json) holds the servers, keys stay `${VAR}` placeholders, and `/mcp` signs in, reconnects, and changes tool exposure from the TUI.
- 🔐 **One file for secrets:** `agent/.env` is the only place live credentials exist, and it is gitignored; the provider reads it through named placeholders.
- 📦 **Self-repairing dependencies:** [scripts/setup-deps.sh](scripts/setup-deps.sh) runs at pi startup and on every checkout/merge, so a fresh clone loads its extensions without a manual `npm install`.

## How to Install ⚡

### Prerequisites 📦

- [bun](https://bun.sh) — the runtime that installs and runs pi
- [pi](https://www.npmjs.com/package/@earendil-works/pi-coding-agent) — install with `bun install -g @earendil-works/pi-coding-agent`
- [git](https://git-scm.com)
- [Node.js](https://nodejs.org) with npm — optional; only for the dev-only typecheck dependencies (`agent/extensions/subagent-herdr/`)
- [Docker](https://docs.docker.com) — optional; only the ralph-loop `--verify` runtime gate needs it
- [firecrawl-cli](https://docs.firecrawl.dev/cli) — optional; the `librarian` agent's research tool, installed with `npm install -g firecrawl-cli`. Needs `FIRECRAWL_API_URL` in `agent/.env` (no API key required for a self-hosted instance)
- [agent-browser](https://github.com/vercel-labs/agent-browser) — optional; the `agent-browser` skill's browser automation CLI, installed with `npm i -g agent-browser && agent-browser install` (the second command downloads the browser binary)
- [herdr](https://herdr.dev) — optional; the `subagent` tool opens a herdr tab per delegated child, so delegation is unavailable without it. Installed with `curl -fsSL https://herdr.dev/install.sh | sh` (also on Homebrew and mise). **Not an npm package** — `npm install -g herdr` is an unrelated placeholder

### Quick install 🚀

```sh
curl -fsSL https://raw.githubusercontent.com/jwmarb/dotpi/master/install.sh | bash
```

Or read it before you run it, which is the better habit with any piped installer:

```sh
curl -fsSL https://raw.githubusercontent.com/jwmarb/dotpi/master/install.sh -o install.sh
less install.sh && bash install.sh
```

It installs pi if missing, clones to `~/.pi`, arms the git hooks, installs the one
extension with npm dependencies, offers to install the [herdr](https://herdr.dev) CLI
that `subagent` delegates through, adds `~/.bun/bin` and `~/.local/bin` to your shell
rc (`.bashrc` or `.zshrc`, autodetected from `$SHELL`, skipped when already present),
and copies `agent/.env.example` to `agent/.env` for you to fill in. It never writes
credentials. The last step asks whether to set up Pi-Bolt beside pi, and
recommends Pi-Bolt; `--yes` or a run with no terminal to ask through takes plain pi
unless `--pi-bolt` is also given (the Pi-Bolt section below has the reasoning both
ways).

An existing `~/.pi` is never clobbered: an existing dotpi clone is updated in place
(and left alone if the tree is dirty), and anything else stops the install until you
consent to a timestamped backup. Since `curl | bash` gives the script no terminal to
prompt through, that case exits rather than guessing — pass `--yes` to accept the
backup up front, or download and run it directly.

| Flag | Effect |
| --- | --- |
| `--dir <path>` | Clone there and symlink `~/.pi` at it |
| `--ref <ref>` | Branch or tag to check out (default `master`) |
| `--yes` | Accept the backup and herdr prompts without a terminal; picks plain pi at the Pi-Bolt question unless `--pi-bolt` is also given |
| `--no-pi` | Do not install pi even if it is missing |
| `--pi-bolt` | Set up Pi-Bolt without asking; pi stays installed as the fallback (unless `--no-pi` was also given) |
| `--no-pi-bolt` | Plain pi only, without asking |

Flags go after `--` when piping: `... | bash -s -- --dir ~/src/dotpi`

#### Windows 🪟

The Windows installer is [install.ps1](install.ps1) — the same steps in PowerShell. It writes the `~/.bun/bin` PATH entry to the user registry (no `.bashrc`/`.zshrc` on Windows) and points `~/.pi` at the clone with a directory **junction** (`mklink /J`, no elevation) instead of a symlink. It uses [setup-deps.ps1](scripts/setup-deps.ps1) for the dependency install, with a Git Bash fallback.

```powershell
powershell -ExecutionPolicy Bypass -c "irm https://raw.githubusercontent.com/jwmarb/dotpi/master/install.ps1 | iex"
```

Or read it first, then run it:

```powershell
powershell -ExecutionPolicy Bypass -c "irm https://raw.githubusercontent.com/jwmarb/dotpi/master/install.ps1 -OutFile install.ps1"
.\install.ps1
```

The same flags work: `--dir`, `--ref`, `--yes`, `--no-pi`, `--pi-bolt`, `--no-pi-bolt`. When piping, flags go through `-Args`:

```powershell
powershell -ExecutionPolicy Bypass -c "irm https://raw.githubusercontent.com/jwmarb/dotpi/master/install.ps1 | iex -Args '--dir C:\src\dotpi'"
```

### Manual steps

1. Clone the repository into `~/.pi` — the directory pi resolves its agent tree from:

   ```sh
   git clone https://github.com/jwmarb/dotpi.git ~/.pi
   ```

2. If you would rather keep the clone elsewhere, point `~/.pi` at it instead:

   ```sh
   ln -s /path/to/dotpi ~/.pi
   ```

3. Create the credential file and fill in the four `LITELLM_*` values:

   ```sh
   cp agent/.env.example agent/.env
   ```

4. Install the extension dependencies:

   ```sh
   bash scripts/setup-deps.sh
   ```

   (On Windows: `powershell scripts\setup-deps.ps1`.)

5. Start pi:

   ```sh
   pi
   ```

   pi self-arms the git hooks (`core.hooksPath → .githooks`) and re-runs the dependency install at startup, so a working checkout keeps itself working across branches.

### Environment Variables 🔧

Both live in `agent/.env` (template: [agent/.env.example](agent/.env.example)), alongside the optional `FIRECRAWL_API_URL`:

| Variable            | Required | Default | Description                                                                                                                          |
| ------------------- | -------- | ------- | ------------------------------------------------------------------------------------------------------------------------------------- |
| `LITELLM_API_KEY`   | yes      | —       | Provider key used by `agent/extensions/litellm.ts` (`Authorization: Bearer <key>`)                                                     |
| `LITELLM_BASE_URL`  | yes      | —       | Provider base URL used by `agent/extensions/litellm.ts`                                                                               |

## Repository Layout 📁

| Path                              | What it is                                                                             |
| --------------------------------- | -------------------------------------------------------------------------------------- |
| `agent/extensions/`               | Local pi extensions; every top-level `*.ts` is auto-loaded at startup (inventory: [`agent/extensions/AGENTS.md`](agent/extensions/AGENTS.md)) |
| `agent/agents/`                   | Subagent definitions — Markdown + YAML frontmatter                                     |
| `agent/skills/`                   | Skills library, `<category>/<skill>/SKILL.md` + reference docs                          |
| `agent/prompts/`                  | Prompt templates (`git-commit.md`: Conventional Commits)                                |
| `agent/themes/`                   | TUI theme (`tokyo-night.json`)                                                         |
| `agent/settings.json`             | pi config: default provider/model/thinking level, retry policy, installed packages      |
| `agent/mcp.json`                  | MCP servers for the builtin MCP extension — keys as placeholders, from `agent/.env`     |
| `agent/.env`                      | The only file with live credentials (gitignored; template is `agent/.env.example`)      |
| `agent/docker/`                   | Tracked reference image for runtime verification                                       |
| `docs/model-configuration.md`     | User guide to model configuration: `settings.json`, agent frontmatter, pi-blackhole workers          |
| `docs/pi-web.md`                  | Operator guide: pi-web — the browser frontend for herdr-hosted pi sessions (QR enroll, mesh/LAN-TLS, daemon lifecycle, stop semantics) |
| `.githooks/`                      | Tracked `pre-commit`, `post-checkout`, `post-merge` hooks                              |
| `scripts/setup-deps.sh`           | Installs each extension's npm dependencies                                             |
| `agent/sessions/`, `agent/subagent-runs/`, `agent/npm/`, `agent/git/`, … | Machine state — all gitignored                                   |

## Extensions 🧩

| Extension          | Registers / owns                                                                                          |
| ------------------ | --------------------------------------------------------------------------------------------------------- |
| `ask-user.ts`      | `questionnaire` tool — TUI option list + free-text fallback, one question at a time                        |
| `changed-files.ts` | `/changed-files`, `/diff` — session change widget with +/− counts                                          |
| `display-file.ts`  | `display_file` tool — opens a file in the platform's default app                                          |
| `dynamic-prompt.ts`| Replaces pi's default system prompt with one built from your discovered agents, tools, skills, and context |
| `git-hooks.ts`     | Self-arms `core.hooksPath` and runs the dependency install at startup                                     |
| `init.ts`          | `/init` — regenerates the per-directory `AGENTS.md` knowledge base                                        |
| `litellm.ts`       | `registerProvider("litellm")` — model catalog, per-token costs, thinking-level maps                       |
| `sessions.ts`      | `/sessions` — resumable session list from pi's own session manager                                        |
| `auto-update/`     | `/update` + `pi_update` tool — version check on session start, at most every 4 hours                       |
| `ralph-loop/`      | `/ralph-loop`, `/ulw-loop`, `/loop-stop` — completion loop with `--verify` gates                           |
| `subagent-herdr/`  | `subagent` / `subagent_tasks` tools — event-driven delegation into herdr tabs                              |
| `pi-remote/`      | `bash`/`write`/`grep`/`find` with an optional `host` parameter, routed over per-host SSH tunnels with no local fallback; remote `on_halt` watches; inert without `remoteAgent` — [its AGENTS.md](agent/extensions/pi-remote/AGENTS.md) carries the rulings |
| `pi-better-edit/` | `read`/`edit`/`undo_last_edit` — vendored upstream with a remote-I/O seam and `(host, path)` store keying; inert without `remoteAgent` |
| `lib/`             | Shared pi-free helpers: the `.env` parser, the layout resolver, the agent parser, widget measuring         |

### Remote hosts (`remoteAgent`) 🌐

[agent/extensions/pi-remote/](agent/extensions/pi-remote/) routes `bash`, `write`, `grep`, `find` (plus the vendored `read`/`edit`/`undo_last_edit` and remote `on_halt` watches) over persistent SSH tunnels: a static Rust agent on each host, one tunnel per host, an optional `host` parameter per call, and no silent local fallback. It is inert until `remoteAgent` is configured — **per project** (`.pi/settings.json`), since a global key would drag every local-only session into remote mode.

```json
"remoteAgent": {
  "default": "dev",
  "hosts": {
    "dev":  { "remote": "user@devhost",  "remoteCwd": "/srv/a" },
    "prod": { "remote": "user@prodhost", "remoteCwd": "/opt/a" }
  }
}
```

- **One authentication per host per machine.** Each host gets a machine-scoped ControlMaster (`ControlPath=/tmp/pi-remote-<uid>-<fnv1a8(host)>.sock`, `ControlPersist=1800`): shared across pi processes, so subagent children join the existing master instead of re-handshaking (FIDO2/MFA hosts included). No process ever exits a shared master; idle masters expire on their own.
- **The agent binary builds once, for the remote's arch.** `x86_64-unknown-linux-musl`, statically linked; the extension builds it at `session_start` when the crate sources are newer than the artifact. This host's rustup is `--no-modify-path`, so builds need `PATH="$HOME/.cargo/bin:$PATH"` (measured ruling in [pi-remote/AGENTS.md](agent/extensions/pi-remote/AGENTS.md)).
- **The fff search family deactivates automatically.** In remote mode `pi.setActiveTools` prunes `ffgrep`/`fffind` every run — no settings toggle; `grep`/`find` are re-registered remotely.
- **E2E:** `bash agent/extensions/pi-remote/e2e/run.sh` — four Docker sshd hosts on ports 2222–2225 ([the harness README](agent/extensions/pi-remote/e2e/README.md) and the [design doc](docs/superpowers/specs/2026-12-12-remote-agent-design.md) own the details). The suites self-skip under `./scripts/check.sh` without Docker.
- **Manual verification (the user's real session):** write the project's `remoteAgent` block (two hosts, one a throwaway), start pi interactively, and confirm the status line (`remote: dev … · prod …`), the `<remote_agents>` prompt section, `bash({ command: "pwd" })` on each host, a `!pwd`, an `on_halt` watch on a host, and `git status` proving the local tree was untouched (the plan's Task 15 Step 4).


## Subagents 🤖

| Agent       | Role                                                          |
| ----------- | ------------------------------------------------------------- |
| `explorer`  | Read-only codebase recon; returns a compressed map with `file:line` references |
| `librarian` | External research: docs via the `firecrawl` CLI, plus dependency source and live behavior |
| `oracle`    | High-stakes architecture consultation; last-resort debugging             |
| `planner`   | Read-only implementation planning; ordered, file-specific steps          |
| `reviewer`  | Read-only code review; findings reported by severity                   |
| `spiker`    | Proves an API's real behavior with a throwaway spike                     |
| `summarizer`| Extracts a long page down to what a question needs — the librarian's own helper |
| `verifier`  | Runs the project's tests/build in Docker; reports pass/fail              |
| `worker`    | Implements a single well-specified change end to end                   |
| `healthcheck` | Diagnoses a stalled or unanswered delegated run; spawned by `subagent-herdr`, not by hand           |

No model column on purpose: a hand-copied one drifts from the frontmatter the moment a file is retuned (`agent/AGENTS.md`: "never copy a table here"). Read the live assignments with `grep -H -E '^(model|fallback_models):' agent/agents/*.md`, and how the chain those lines build is routed in [docs/model-configuration.md](docs/model-configuration.md).

Every agent declares `model` + `fallback_models`, and together they are that agent's **runtime** model chain: the child runs on `fallback/auto` and walks that chain when its own model calls fail (provider down, rate-limited, unknown model) — not when it fails its task. A declaration with no usable reference is refused before launch. The handoff machinery (`childFallbackChain`, `PI_FALLBACK_CHAIN`) is owned by [agent/extensions/subagent-herdr/AGENTS.md](agent/extensions/subagent-herdr/AGENTS.md); the user-facing walkthrough is [docs/model-configuration.md](docs/model-configuration.md). Read-only agents carry no `write`/`edit`: the `tools` list is the enforcement.
A child delegated a **kanban card** works by the list it keeps: it builds the card's steps into its `todo` list before other work, and `subagent_done` is refused (through the same bounded budget as a missing answer) while the list is empty or items are still open. The kanban board reads that list straight from the child's session file and renders per-card progress, so the list *is* the card's progress.

### Repo-local agents and skills (`<REPO_ROOT>/.pi/`)

Run pi from a checkout that carries its own `.pi/` and that tree layers over the global `agent/` tree, project first:

```
<REPO_ROOT>/.pi/
├── settings.json   # even `{}` — makes pi ask for trust (see below)
├── agents/         # *.md, same frontmatter as agent/agents/; worker.md here replaces the global worker
├── skills/         # <skill>/SKILL.md (or <category>/<skill>/SKILL.md), shadows a same-named global skill
├── mcp.json        # pi core: project MCP servers / overrides
└── SYSTEM.md, prompts/, themes/, extensions/   # pi core
```

Agents resolve first-wins by name — project agent, then the global `agent/agents/` one, then agents shipped by project skills, then by global skills — and the roster's **From** column shows `project` / `project skill: x`. Nothing in the project layer loads until pi trusts the project (the prompt on first run, or `--approve`). pi does not treat `agents/` alone as needing trust, so a `.pi/` holding *only* `agents/` would never be asked about: it is **ignored** until it also has a trust-requiring file such as `settings.json`. Delegated children in the same repo inherit the decision (`--approve`/`--no-approve`); a child in a *different* directory gets `--no-approve` when that directory is trust-requiring with no saved decision (a saved one is honored), and the `ralph-loop` gate's reviewer/verifier always stay the global ones.

Prefer skills nested under `.pi/agents/` (`.pi/agents/skills/<skill>/SKILL.md`)? pi core loads them from `.pi/settings.json` → `{ "skills": ["agents/skills"] }` (project paths resolve from `.pi/`; live-checked: listed under `--approve`, absent under `--no-approve`). Such a dir is pi-catalogue-only, though: skill-shipped agents and `tools:` gating scan `.pi/skills/` alone, so keep a skill there when it ships agents or tools.

## Skills 🃏

Every skill lives under a category directory — `agent/skills/<category>/<skill>/SKILL.md` — and the skill directory's *name* is its identity, so refiling one is a pure `git mv`. A test walks the live tree and fails if a skill is left loose at the top level. Each skill is a `SKILL.md` entry point with sibling docs (`tests.md`, `REPORT.md`, `PATTERNS.md`, …) loaded on demand — progressive disclosure. Some set `disable-model-invocation: true`: interview and workflow skills that need a human in the loop fire only from a slash command. Personal-identity skills are kept on disk and gitignored rather than placeholdered, under a category like everything else.

```sh
find agent/skills -name SKILL.md | wc -l                        # the local set, as it actually is
grep -rl 'disable-model-invocation: true' agent/skills | wc -l   # how many are slash-only
```

## Commands ⌨️

```sh
pi /update                                         # check for + install a pi update
pi /mcp                                        # builtin MCP manager: sign in, reconnect, change exposure
pi /reload                                         # hot-reload extensions after editing them
pi /sessions                                       # list/resume previous sessions
pi /diff                                           # review changed files (+/− counts)
pi /init                                           # regenerate the AGENTS.md knowledge base
pi /ralph-loop <goal> [--verify[=static|runtime|both]] [--max-iterations=N]
pi /ulw-loop <goal>                                # same loop, plus the ultrawork intensity directive
pi /loop-stop                                      # stop the running loop
```

## Architecture 🏗️

```mermaid
%%{init: {"theme":"neutral"}}%%
flowchart LR
    Y["You (terminal)"] --> TUI["pi TUI"]
    INV["agents/ · skills/ · extensions/"] -->|"discovered at startup"| DP["Orchestrator system prompt"]
    DP --> TUI
    TUI -->|"tool calls"| EXT["Local extensions"]
    EXT -->|"chat completions"| LLM["litellm provider"]
    EXT -->|"mcp__* tools"| MCP["builtin:mcp"]
    LLM --> GW["LiteLLM gateway"]
    MCP --> GW
    EXT -->|"subagent tool"| HR["herdr workspace"]
    HR -->|"spawn"| CH["child pi session"]
    CH -->|"done notice"| TUI
```

Notice that everything pi loads at startup — the prompt it writes, the tools it offers, the providers it calls — resolves to a file in this repo; the only traffic that leaves the machine is the gateway connection.

## Testing 🧪

The one command that checks everything — what the pre-commit hook runs:

```sh
./scripts/check.sh                 # every source imports, every typecheck scope, every suite
CHECK_STAGED=1 ./scripts/check.sh  # ...against the git index, so a partial stage cannot pass
```

To run a suite directly, use an **explicit path**: a bare `bun test` sweeps in the vendored
checkouts under `agent/git/` and `agent/npm/` and reports hundreds of failures unrelated to
this repo.

```sh
bun test agent/extensions/lib/                        # shared helpers, plus the top-level
                                                      #   extensions imported from here
bun test agent/extensions/trade-journal/lib.test.ts   # trade-journal mode logic
bun test agent/extensions/subagent-herdr/lib.test.ts  # herdr
bun test agent/extensions/ralph-loop/lib.test.ts      # ralph-loop
bun test agent/extensions/model-fallback/lib.test.ts  # fallback-chain state machine
```

A test file may **not** sit directly in `agent/extensions/` — pi auto-loads every top-level
`*.ts` there, so a `bun:test` import would break startup. That bars the test file's
*location*, not its imports: a test in `lib/` imports `../<extension>.js` and exercises a
top-level extension's logic directly.

Typecheck has one scope per directory that declares a `tsconfig.json`; `check.sh` discovers
and runs them all — five in the current tree (`agent/extensions/` and its `kanban/`,
`model-fallback/`, `ralph-loop/` and `subagent-herdr/` subdirectories). By hand:

```sh
cd agent/extensions                 && ./subagent-herdr/node_modules/.bin/tsc -p tsconfig.json
cd agent/extensions/kanban          && ../subagent-herdr/node_modules/.bin/tsc -p tsconfig.json
cd agent/extensions/model-fallback  && ../subagent-herdr/node_modules/.bin/tsc -p tsconfig.json
cd agent/extensions/ralph-loop      && ../subagent-herdr/node_modules/.bin/tsc -p tsconfig.json
cd agent/extensions/subagent-herdr  && ./node_modules/.bin/tsc -p tsconfig.json
```

## Conventions 📏

- **Parse errors are startup-fatal.** Pi auto-loads every top-level `agent/extensions/*.ts`; a test file placed there breaks pi startup. Tests live in subdirectories.
- **One parser per format.** `lib/dotenv.ts` owns `agent/.env`, `lib/agents.ts` owns the `agents/*.md` frontmatter, `subagent-herdr/rundir.ts` owns the run-directory shapes and the wake-notice grammar. Two parsers drift, and drift is how credentials and spawn arguments get out of sync.
- **Widgets must measure.** Hand-built widget lines render through `fitLines`/`fittedWidget` (`lib/widget.ts`): a line wider than the terminal throws in pi's TUI host and kills the process.
- **Secrets live only in `agent/.env`.** `litellm.ts` reads `LITELLM_API_KEY` lazily and `firecrawl-cli.ts` loads `FIRECRAWL_API_URL` into the real `process.env`; a literal key in a tracked file defeats both.
- **Commits follow Conventional Commits** per [`agent/prompts/git-commit.md`](agent/prompts/git-commit.md).

## Pi-Bolt ⚡

[Pi-Bolt](https://github.com/opensec-git/Pi-Bolt) is pi compiled ahead of time: it starts faster, streams with less CPU and uses less memory. This config runs under both. They share `~/.pi/agent`, so `pi` and `pi-bolt` can be used interchangeably; the `migrate-pi-bolt` twin's `--check` remains the parity checker.

Both installers ask which of the two to set up, and the recommendation is **Pi-Bolt**: ahead-of-time compilation is what buys the faster start, the cheaper streaming and the smaller footprint. Pick **plain pi** instead while you are editing the harness itself — Pi-Bolt compiles the extensions into its executable, so an edited one runs from its source with a warning until you re-compile it, and that re-compile loop is pure overhead when you touch an extension every few minutes. That reasoning is Linux/macOS-only: as of Pi-Bolt 1.0.9 upstream refuses `pi-bolt compile` on Windows, so there an edited extension loads from source under either binary — and Pi-Bolt's default build has no JIT, so it loads interpreted where plain pi's runtime would JIT it. The further case for plain pi on Windows is that one runtime then runs everything, including the subagent children Pi-Bolt leaves on bun. The choice is not permanent either way: `pi` is installed first and stays installed (unless you pass `--no-pi`), both binaries read the same `~/.pi/agent`, and picking plain pi never uninstalls a Pi-Bolt that is already there. Unattended runs take the conservative answer — `--yes`, or a piped run with no terminal to ask through, installs plain pi unless `--pi-bolt` is also given.

Setup is a pair of scripts per platform, with the same four commands on both — the Windows fourth refuses, and says why:

```sh
bash scripts/migrate-pi-bolt.sh           # set it up (the installers ask; or: --pi-bolt)
bash scripts/migrate-pi-bolt.sh --check   # what is set up; changes nothing
bash scripts/migrate-pi-bolt.sh --undo    # back to plain pi only
bash scripts/pi-bolt-compile.sh           # re-compile after editing an extension
```

The Windows twin is native PowerShell — no `python3`, no Git Bash — and it runs Pi-Bolt's own signed Windows installer:

```powershell
powershell -NoProfile -ExecutionPolicy Bypass -File scripts\migrate-pi-bolt.ps1            # set it up
powershell -NoProfile -ExecutionPolicy Bypass -File scripts\migrate-pi-bolt.ps1 --check    # what is set up; changes nothing
powershell -NoProfile -ExecutionPolicy Bypass -File scripts\migrate-pi-bolt.ps1 --undo     # back to plain pi only
powershell -NoProfile -ExecutionPolicy Bypass -File scripts\pi-bolt-compile.ps1            # refused on Windows; the script says so
```

The setup keeps the bun `pi`, because `setup-deps.sh` finds pi's own packages by following it and exposes them through a `node_modules` link at the repo root; the board pane and every suite resolve `@earendil-works/*` through that link — or, in the four scopes that carry one, through their tsconfig `paths` entry instead. It adds two Pi-Bolt-only settings that plain pi ignores, swaps pi-fff for the JIT-free `opensec-pi-fff` under Pi-Bolt only, and compiles the extensions in (verified, with automatic rollback on failure) — on Windows that compile is skipped, so extensions load at run time. On Windows, subagent children still run the bun `pi`.

## OS Compatibility

Linux, macOS, and Windows. The configuration itself is plain JSON/TypeScript/Markdown and platform-agnostic; the installer is the only OS-specific piece, and it comes in two twins — `install.sh` (bash, for Linux/macOS) and [install.ps1](install.ps1) (PowerShell, for Windows) — that do the same job in each OS's idiom:

| | Linux / macOS (`install.sh`) | Windows (`install.ps1`) |
| --- | --- | --- |
| `~/.pi` pointer | symlink (`ln -s`) | directory junction (`mklink /J`) |
| PATH | appends to `.bashrc`/`.zshrc` | user-registry `PATH` |
| dependency install | `scripts/setup-deps.sh` | `scripts/setup-deps.ps1` (Git Bash fallback) |
| Pi-Bolt setup | `scripts/migrate-pi-bolt.sh` + `pi-bolt-compile.sh` | `scripts/migrate-pi-bolt.ps1` + `pi-bolt-compile.ps1` (native, no `python3`) |

Two things are genuinely Linux/macOS-only and degrade on Windows: the `--verify` runtime gate needs a Docker daemon (the loop reports `inconclusive` without one, it never assumes success), and the git `pre-commit` hook runs through Git Bash. Everything pi *loads* — extensions, subagents, skills, provider wiring — is identical across platforms; `display-file` and the subagent tool both branch on `process.platform` for the parts that touch the OS.

## Known Limitations ⚠️

- **Test/host version skew.** `bun test` resolves the packages pi normally injects by walking up to `~/node_modules`, which lags the running pi (0.75.4 vs 0.85.1 today). A test that passes here can still disagree with the live host.
- **Runtime verification needs Docker.** Without a working daemon the `--verify` gate returns `inconclusive` and the loop stops rather than assuming success — "I could not run it" never reads as "it works".
- **Tests are not type-checked.** Every tsconfig scope excludes `*.test.ts`, so no scope typechecks the test suites. bun runs them and `check.sh` discovers them, but a type slip in a test surfaces at `bun test` runtime, not at `typecheck`.
- **Image reads delegate to the local tree.** In remote mode `read` delegates image blocks to the built-in read, which reads the local filesystem — an image "on" a remote host is served from the local tree (probe residual finding 3; documented, not fixed).
- **`grep` does not surface the engine or its own truncation flag.** The agent reports which engine ran (`rg`/`grep`) and a `truncated` flag; the extension surfaces the match-limit and byte-cap truncations in `details`, but not those two.
- **`!` commands ride the primary tunnel.** `user_bash` carries no `host` parameter (v1; noted, not fixed).
- **Host routing is per-call, not last-writer-wins.** The ambient host slot is an `AsyncLocalStorage` (probe finding 4, fixed in 544b6a3): two overlapping calls for different hosts never see each other's host.

## Credits 🙏

- The `/ralph-loop` and `/ulw-loop` completion loops are ports of [oh-my-openagent](https://github.com/code-yeongyu/oh-my-openagent)'s commands of the same name; `/init`'s tiering borrows from its `init-deep` scoring matrix.
- Most of the skills in `agent/skills/` come from [Matt Pocock's skills](https://github.com/mattpocock/skills).

---

Created with ❤️ by Joseph Marbella
