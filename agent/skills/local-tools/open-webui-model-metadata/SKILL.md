---
name: open-webui-model-metadata
description: "Apply or update model names, descriptions, and avatars on a remote Open WebUI instance from an agent outside it — any shell with the open-webui-quality-improvements checkout — through the apply_metadata.py harness script over the instance's HTTP API. Dry-run by default; --apply writes. Triggers: \"sync model metadata\", \"fix my Open WebUI model picker\", \"apply metadata to my instance\", \"push the metadata library to my instance\"."
---

# Open WebUI Model Metadata — harness

Every model in a remote instance's picker shows up as a raw route id — `qwen/qwen4-35b-a3b` —
with a generic name and no description. This skill applies the curated library's humanized
names ("Brand: Model Name"), short researched descriptions, and family avatars by running
`apply_metadata.py` (stdlib-only Python) against the instance's HTTP API. No tool or skill
install on the instance is needed.

The script lists the **served catalog** (`GET /api/models`, the source the picker draws from)
and brands only the entries whose `name` shows no human branding: empty, still containing `/`
(Open WebUI falls back to the raw route-id as `name` — `qwen/qwen4-35b-a3b`), or equal to the
id. A model with a human display name — no `/` in it — is left alone (`already named`). For
those candidates: one that already has a
workspace record is updated; one that has **no** record gets its record **created** under
`--apply` — `--no-create` opts out (those are skipped `no workspace record` instead).

## Where this lives

- **Canonical**: `/home/joseph/open-webui-quality-improvements/open-webui-auto-model-metadata/harness/SKILL.md`
- **Catalog copy**: `~/.pi/agent/skills/local-tools/open-webui-model-metadata/SKILL.md` — a
  byte-identical install. Refresh with `cp <canonical> <copy>`; edit only the canonical.

## Prerequisites

- The repo checkout at `/home/joseph/open-webui-quality-improvements`.
- `python3` — stdlib only; nothing to pip install.
- Credentials, precedence **CLI flags > environment > `.env`**: `OPENWEBUI_URL` (or
  `OPEN_WEBUI_URL`), and either a token (`OPENWEBUI_TOKEN` / `OPEN_WEBUI_JWT` / `JWT` /
  `TOKEN` / `API_KEY`) or `OPENWEBUI_EMAIL` + `OPENWEBUI_PASSWORD`.
- The script reads `./.env` in the **current directory** first, then the folder's `.env` —
  run from the repo root to use the root `.env` (which holds `OPEN_WEBUI_JWT`).

## Procedure

### Step 1 — refresh the library (optional)

`git -C /home/joseph/open-webui-quality-improvements pull --ff-only`, and check whether
`open-webui-auto-model-metadata/skill/models/` changed. If the pull leaves conflict markers
(`<<<<<<<`, `=======`, `>>>>>>>`) in any `metadata.json`, the script hard-fails before any
network call and lists the offending files. For each one:

1. Show the operator both versions of the conflicting entry.
2. Ask: "Model `<id>` has conflicting metadata. Which version do you want to keep?" — never
   guess a winner; a wrong name, description, or avatar is exactly what this skill exists to
   prevent.
3. Apply their choice, remove the markers, commit, and re-run.

*Done: no conflict markers remain in the library (or the pull was a no-op).*

### Step 2 — dry-run first, always

```bash
cd /home/joseph/open-webui-quality-improvements
python open-webui-auto-model-metadata/apply_metadata.py
```

Dry-run is the **default** — there is no `--dry-run` flag; `--apply` is the only way to write.
The run only GETs and HEAD-probes avatar URLs; nothing is written. It lists the served
catalog (`/api/models`) and reports per model what it would do: **would-update** (a record
exists and would change) or **would-create** (tagged `[new record]` — served, raw-named,
library-matched, no record yet) under Updated, or a **Skipped** reason — `already named`
(a human name — no `/` in it — exists) among them. Read the three lists — **Updated**,
**Skipped**, **Errors** —
plus the Summary and Mode lines. A large `already named` skip count is the HEALTHY steady
state after a successful apply — every previously branded model now serves a human name and
is skipped (40 of the 42 skips on the operator's instance today); report it as such, never as a
problem. Avatar URLs default to the published repo's raw base; `--no-probe` skips the HEAD
probes, `--avatar-base-url` overrides the base.

*Done: the report is in hand; Errors is empty or explained.*

### Step 3 — staged apply

Apply to one model first:

```bash
python open-webui-auto-model-metadata/apply_metadata.py --apply --model baidu/ernie-5.5-flash-preview
```

`--model` is repeatable and matches **normalized** ids — `--model openai/gpt-oss-120b` selects
an entry stored as `~openai/gpt-oss-120b:free` — and it **bypasses the name gate**: a model
the operator targets is a candidate even when it already has a display name. Pick the pilot
from the dry-run's Updated list; `baidu/ernie-5.5-flash-preview` is a real raw-named served
model with a library entry on this instance. Ask the operator to check Admin Panel →
Workspace → Models and the chat picker. Then apply the rest, optionally capped:

```bash
python open-webui-auto-model-metadata/apply_metadata.py --apply [--limit N]
```

`--limit` caps the matched set in list order, which can differ between a dry-run and a later
apply; use `--model` for the exact pilot. Models beyond the cap are not listed — the
Summary counts only the processed set.

*Done: the operator confirmed the pilot record in the picker; the remaining apply ran.*

### Step 4 — report

Report the lists verbatim, then the Summary and Mode lines:

- **Updated** — `id: old name -> new name`, avatar: `<path>` (served by URL), `left untouched`,
  or `no avatar`; a created record is tagged `[new record]`.
- **Skipped** — id and reason: `no metadata`, `no family folder`, `no provider segment`,
  `no write access`, `no avatar — <reason>`, `already named`, `not served` (a `--model`
  value the instance does not serve), `no workspace record` (`--no-create`, or the record was
  deleted mid-run).
- **Summary** — `X would-update, Y would-create, Z skipped, U unchanged, E error(s)` on a
  dry run; `X updated, Y created, Z skipped, U unchanged, E error(s)` on apply.
- **Errors** — id and the message verbatim. Unchanged models appear only in the Summary
  unless they carry a verdict: a missing avatar lands under Skipped (`no avatar — <reason>`),
  a probe-skip annotation under Notes.
- **Notes** — printed only when non-empty: id and `[annotation]` for an unchanged model whose
  probe was budget-skipped. When the HEAD-probe failure budget is spent, Updated/Skipped lines
  carry `[skipped — consecutive transport failures]`; avatars are then written
  unverified (fail-open) — use `--no-probe` on instances with no outbound internet.

If EVERY candidate skipped with `no provider segment`, say so plainly: the served catalog
holds bare ids — no `provider/` prefix in the **id** (this skip is decided by the id alone;
a slash-bearing NAME still lands here when the id has no provider); the library cannot match
them by design (it never guesses across vendors) — that is an instance-side naming
situation, not
a library gap.

Exit codes: **0** clean (dry-run or apply; unchanged-only counts as clean); **1** when Errors is
non-empty, the library JSON is malformed, an API error escapes the per-candidate loop, or
the credential is not an admin's; **2**
for usage/credential errors (argparse), conflict markers, an empty library, a malformed
`--avatar-base-url`, a malformed /api/models response, or a mid-run transport/config abort
(the report still prints first);
**130** when interrupted (Ctrl-C) — also after the report.

## Rules

- **Create records ONLY for served models whose name shows no human branding (empty, contains
  `/`, or equals the id) AND that the library matches, and ONLY under `--apply`** (`--no-create`
  opts out). Never invent ids the
  instance does not serve; never rename a model that already has a human name
  (no `/` in it) unless
  `--model` targets it. Every create is verified by reading the record back, and the create
  body carries a `commit_message` naming the tool and model — servers that do not support
  the key ignore it (the 0.13.x `ModelForm` is extra='ignore'). Every update stays a
  read-modify-write through `POST /api/v1/models/model/update` changing only name,
  `meta.description`, and `meta.profile_image_url`, verified by reading the record back.
  Re-runs are quiet: a record already at the library state comes back unchanged while its
  served entry is still raw-named, and once branded the served entry is human-named, so the
  next run skips it `already named`.
- **Never echo tokens** into chat, logs, or commits.
- Exit 1 means Errors occurred — report them; do not retry blindly.
- HTTP 401/403 on sign-in (`/auths/`) — or on `GET /api/models` — means the credential
  expired. Tell the operator to
  refresh the JWT (browser `localStorage.token`, ~4-week expiry) or mint an `sk-` API key
  (Settings → Account → API Keys; needs `ENABLE_API_KEYS`). Never report "nothing to change"
  on an auth failure. A 401 whose body says `MODEL_ID_TAKEN` is NOT an expired credential —
  it is a mid-run create collision (the record appeared during this run): re-run (the Errors
  line already carries the hint).
- Avatars reach the picker as URLs into the published repo: the operator's browser must reach
  `raw.githubusercontent.com`, and the instance must run with
  `ENABLE_PROFILE_IMAGE_URL_FORWARDING=true` — otherwise the picker silently shows the default
  image. That is a deployment note, not a write failure.
- A definitive 404/410 on an avatar URL fails closed to `no avatar` (name + description still
  apply); transport errors fail open. Avatar images must be pushed to the repo's default
  branch — an unpushed image 404s.

## Relationship to the in-instance skill and tool

One library (`skill/models/`), one normalization/avatar/report spec, two entry points:

- **Inside the instance**: `skill/SKILL.md` + `tool.py`, installed by `install.py` — the tool's
  `jwt` Valve holds the credential; its `dry_run` Valve defaults to `true`.
- **Outside it (this skill)**: `apply_metadata.py` — credentials from flags/env/`.env`;
  dry-run by default, `--apply` to write.

Applying through the harness needs no tool or skill install on the instance.