# agent — the runtime tree pi reads: data files, their grammars, and machine state

This tier owns the **non-code** configuration: agent and skill definitions, prompts, the
theme, provider/MCP config, the verification base image, and the gitignored state dirs.
Code that reads them lives in `extensions/` and `extensions/lib/` (each with its own AGENTS.md); shared parser/helper contracts live in `extensions/lib/AGENTS.md`. The delegation mechanism behind
`skills:`/`callable_by` is in `extensions/subagent-herdr/AGENTS.md`. **No commands are
declared here** — it is data; checks run from the repo root (`scripts/check.sh`), and the
grammars are pinned by `extensions/lib/agents.test.ts` and `skill-catalogue.test.ts` (walks the live `skills/`).

## WHERE TO LOOK

| Question | Answer |
|---|---|
| Which agents exist, on what model | `agents/*.md` — 10: explorer, healthcheck, librarian, advisor, planner, reviewer, spiker, summarizer, verifier, worker. Read frontmatter for models; never copy a table here. Skill-shipped agents also live in `skills/<leaf>/agents/*.md` (`technical-analysis` is the only real provider: `journal-curator`, `journal-observer`, `journal-reflector`; the other `agents/` dirs hold `openai.yaml` only — `lib/skill-catalogue.test.ts:129-136`) |
| Which skills exist / are slash-only | `find agent/skills -name SKILL.md`; `grep -rl 'disable-model-invocation: true' agent/skills` — count with the grep, never keep a number here. Skills sit directly under `agent/skills/` (flat); `skills/uarizona-hpc/` is the personal-identity slot — discover whether it is present with `find agent/skills -name SKILL.md` — the `.gitignore` rule `*/skills/uarizona-hpc/` ignores that one skill, not the directory |
| Skill with its own tool/agents | `technical-analysis` is the only skill declaring `tools: trade_journal` (`skills/technical-analysis/SKILL.md:3`, 3 `agents/*.md`, each `callable_by: orchestrator`, no `openai.yaml`); `automate-browser` declares `allowed-tools:` + `hidden: true` — its directory is `agent-browser`, so leaf dir ≠ frontmatter `name:`. Other `agents/` dirs hold `openai.yaml` only (presentation, defines no agents) |
| Prompt templates | `prompts/git-commit.md` (`name: git-commits`) |
| Builtins / packages / router | `settings.json`: `extensions` = `+builtin:mcp`, `+builtin:codemode`, `-builtin:llama.cpp`, `-builtin:herdr`; `defaultProvider/defaultModel` = `fallback/auto`; `defaultThinkingLevel: xhigh`; `modelFallback.*`; `remoteAgent`; `subagentCategories`; `packages`; `piBolt.*`; `startupFetch` |
| Provider overrides | `models.json` — `providers.<name>.{baseUrl, api, apiKey, models[{id, contextWindow, maxTokens}]}`; `eagle` → `http://eagle.lan:8080/v1` (LAN host, not portable) |
| MCP servers | `mcp.json`: `robinhood` (`oauth: {clientName}`, `timeout: 60`, and a 4-getter `toolExposure` pin — `get_accounts`, `get_equity_quotes`, `get_equity_positions`, `get_portfolio` direct) and `github` (static `Authorization: Bearer ${GITHUB_TOKEN}` header and a 4-tool `toolExposure` pin — `issue_read`, `list_issues`, `pull_request_read`, `get_file_contents` direct; no `timeout`); neither has an `exposure` key |
| Secret key names | `.env.example` (`LITELLM_API_KEY`, `LITELLM_BASE_URL`, `FIRECRAWL_API_URL`, `GITHUB_TOKEN`); real `.env` is ignored |
| Theme keys | `themes/tokyo-night.json` — `colors` values are `vars` names, empty string = unset; its `$schema` escapes the repo to the global pi package's `theme-schema.json` (while `settings.json` uses the in-repo `../schemas/pi-settings.schema.json`) |
| Verifier container | `docker/verify-base.Dockerfile` — `node:24-slim`, `AGENT_BROWSER_VERSION=0.38.1`, `WORKDIR /project`, world-writable `/artifacts`, build-time smoke test (`:89`), no CMD/ENTRYPOINT; parent of generated `verify-images/<projectSlug>/` (slug = sanitized 32 chars + sha256(cwd)[:8], `ralph-loop/image.ts:406-414`) |

## CONVENTIONS

- **`settings.json` load-bearing keys:** `fallback/auto` (a real model disables the router), `retry.provider.maxRetries: 0` (provider retry fights the router), `modelFallback.*`, `extensions`, `packages` (object form `extensions: ["-…"]` excludes a package extension), `piBolt.packagesOverlay` (boolean; keeps `opensec-pi-fff` out of plain pi). `-builtin:herdr` matters: Pi-Bolt's reporter labels the pane `pi-bolt`, so `herdr agent start --kind pi` fails `agent_kind_mismatch`.
- **MCP is pi's built-in extension** (`+builtin:mcp`); no local `extensions/mcp/`. `${VAR}` expands in `headers`/`env` only — `url` is validated before expansion, so a secret URL needs `pi.registerMcpServer()` from an extension. OAuth tokens land in ignored `mcp-auth.json` (`mcp-auth/` is old leftovers). Manage with `/mcp`. The forced orchestrator prompt suppresses core's sections, so `dynamic-prompt.ts` synthesizes the indirect-MCP-servers note from `mcp.json` at prompt time (`extensions/lib/mcp-config.ts`). Omitted `exposure` is the default (`extensions/lib/mcp-config.ts:62-88`: absent means `codemode`), so use codemode `searchTools()` for the default; `tool_search` is only for `deferred` exposure. Neither current server is deferred (see the MCP row above).
- **Agent frontmatter vocabulary** (parsed only by `extensions/lib/agents.ts`): `name`, `description`, `tools`, `model`, `fallback_models`, `skills`, `callable_by`. snake_case — a camelCase key silently never matches. Body = child system prompt verbatim (+ skills catalogue).
- **`description` is the routing signal** ("use me when…"). **`tools` is an allowlist and the read-only agents' enforcement** — never add file-writing tools to a read-only agent; widen a read-only agent only for an approved delegation or messaging capability, and record the matching `callable_by` edge/body/tests.
- **`skills:` is the only way a child sees skills**; it also needs `read`/`read_skill`. Identity is the leaf dir name only; a SKILL.md's frontmatter `name:` may differ — e.g. `agent-browser` declares `name: automate-browser`; skill-tree lookup belongs to `extensions/lib/skill-tree.ts`.
- **`callable_by` is the delegation graph; absent = orchestrator-only.** Sentinels `orchestrator` and `any` (unused). Live edges: `planner → advisor`; `worker → librarian` (its `reviewer, verifier` edges are an unused capability — `worker.md` grades nothing and the orchestrator grades once per deliverable; to enforce that, drop `worker` from their `callable_by` and from `EXPECTED`, and `lineageRejection` refuses the spawn); `reviewer, verifier, spiker, advisor → librarian`; `librarian → summarizer, spiker, explorer`. Adding an edge = callee's `callable_by` + caller's body + `EXPECTED` in `subagent-herdr/lib.test.ts`. Enforced by `lineageRejection`/`delegationRoster` in `extensions/lib/agents.ts`.
- **`fallback_models` feeds the child's router**: `childFallbackChain` (`subagent-herdr/lib.ts`) → `PI_FALLBACK_CHAIN`, child always on `fallback/auto`. Entries may pin `ref|level` (`off|minimal|low|medium|high|xhigh|max`; grammar in `model-fallback/lib.ts` `parseChainItem`). An explicit delegation `model` yields a singleton chain. Verify refs on the gateway (`/model_group/info`) — an unreachable tail degrades a running child.
- **Searching agents declare `ffgrep`/`fffind`**; never `fff-multi-grep` (needs `PI_FFF_MULTIGREP=1`). **Spawning agents declare `subagent_tasks`** and pass `cwd` when the grandchild must read another tree.
- **`healthcheck` is spawned only by `subagent-herdr`** (`requestHealthCheck`); it lacks `subagent` tools, which blocks recursive health checks.
- **Mentioning `<result>` in a prompt makes it a runtime contract**: the child cannot complete until it writes a full `<result>…</result>` as visible text (not reasoning, not a `subagent_done` argument).
- **Slash-only skills** (`disable-model-invocation: true`) need a human; `argument-hint` prefills.
- **Personal-identity skills are ignored, not automatically untracked**, via a `.gitignore` path (`skills/uarizona-hpc/`); tracking requires git, not placeholders.
- **The superpowers bootstrap extension is excluded** (`-.pi/extensions/superpowers.ts`): its every-turn mandate pressures slash-only skills and its tool mapping is wrong here. `pi list` shows `(filtered)`.

## ANTI-PATTERNS

- Hand-editing gitignored state: `sessions/`, `subagent-runs/`, `verify-images/`, `fff/`, `npm/`, `git/`, `cache/`, `.firecrawl/`, `pi-blackhole/*`, `auth.json`, `models-store.json`, `mcp-auth.json`, `trust.json`, `run-history.jsonl`, `settings.json.bak`, `logs/`, `analytics/`, `*.log`, `agent/crashes.json` (`.gitignore:184`; verify tracking separately with `git ls-files`). **Exception:** `pi-blackhole/pi-blackhole-config.json` (edit directly or `/blackhole settings`) — its `.gitignore` negation makes it trackable, but verify tracking separately. Ignore shapes differ (contents vs path); check `git check-ignore -v <path>`.
- Avoid recursive `du`/`grep -r` over all of `agent/`; measure specific subtrees with `du -sh`.
- Following `git/github.com/obra/superpowers/AGENTS.md` — the vendored package's guide, not this repo's.
- Editing `docker/verify-base.Dockerfile` without building and running it; every line was a bug first.
- Duplicating a skill to tweak a section, or restating one `superpowers` already ships.
