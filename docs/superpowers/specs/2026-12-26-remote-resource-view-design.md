# Remote resource virtualization design

Date: 2026-12-26 · Size: project · Status: **rev 3 — approved with custom Pi-Bolt core and required autocomplete**

## Intent and why

A locally launched pi process currently reads AGENTS/context files and skill files from the local filesystem even when pi-remote's environment is a remote host. That can expose local project A's instructions and skills while the model is working in remote project B.

The requested behavior is:

- In remote mode, pi must use remote project B's AGENTS/context files and project-local skills instead of local project A's.
- Globally installed local skills remain available in remote mode.
- Remote B's project-local skills must also be visible and invocable.
- Local project A's project-local skills and context must not be read or advertised after the remote connection is established.
- Local mode remains unchanged.

Questionnaire decisions: **virtual remote resource view**, **global local + remote B project skill union**, and **global installation resources only as local exceptions**.

## Goals

- Make remote B look like the project filesystem to pi's resource loaders without replacing the local pi process.
- Load remote B's AGENTS/context content and project skill metadata over the existing tunnel.
- Preserve global local skills while excluding project A skills and context.
- Support both `/skill:name` expansion and model-driven reads of remote skill files and their relative references.
- Fail loudly on tunnel/path failures; never silently fall back to local project A.

## Non-goals and anti-goals

- This is not a complete virtual filesystem, a remote pi process, sshfs, or a filesystem mirror.
- It does not change local-mode behavior or the existing environment-switch semantics.
- It does not execute skill scripts; skills are prompt/resource content only.
- It does not silently read local project A to make a remote resource appear to work.
- Ordinary writes remain outside this design unless a remote skill's read path requires a corresponding policy change.

## Constraints

- Reading local project A's `.pi/settings.json` once to bootstrap `remoteAgent` is allowed; it is configuration discovery, not project context loading.
- Global installation resources under the local agent directory, including global skills, may remain local. Local project A's `projectPiDir` is not a general remote-mode exception.
- Runtime scope approved 2026-12-26: build a custom Pi-Bolt 1.11.0 core with the narrow resource-loader/input bridge, carry the corresponding bridge into stock pi 1.4.0, and test both launch paths. Editing node_modules alone is not sufficient for the precompiled Pi-Bolt binary. Remote-only skills must appear in Pi's / slash-command autocomplete as well as being typed-invocable and advertised to the model.
- The configured remote host and its live cwd are treated as explicit user permission to read B's AGENTS/context and project skills. No additional remote-project trust prompt is introduced by this design.
- Remote project skill discovery covers the project resource locations pi would use under B (`.pi/skills` and applicable trusted `.agents/skills` ancestor locations), with the exact trust/discovery rules settled in the implementation plan.
- Remote resources must not be silently stale after an environment host/cwd switch or `/reload`; refresh/invalidation behavior is part of the plan.
- No local fallback is permitted when remote discovery or reading fails.

## Approaches

1. **Virtual remote resource view (chosen).** Keep the local pi process and existing tunnels. Fetch remote context and skill resources, replace the relevant prompt inputs, and intercept skill expansion and resource reads. This is the smallest change that preserves the current session and tunnel architecture, but it requires explicit handling of pi's synchronous loaders and path policy.
2. **Run pi on the remote host.** Native loaders see B directly, but this is a major process, extension deployment, and session architecture change.
3. **Mount or synchronize B locally.** Native loaders can use a mounted/mirrored path, but mount/sync lifecycle and stale-cache behavior add a second filesystem consistency problem.

## Proposed architecture

1. Add a classified remote-resource path/operation layer for direct remote absolute paths beneath the selected live remote cwd. It must not route those paths back through the legacy local-display `mapPath` or accidentally read local A. Global-local exceptions are narrower than today's `agentDir`/`projectPiDir` exceptions.
2. In remote mode, replace the prompt's context-file and skill inputs with: global local resources plus resources discovered from remote B. The prompt cwd remains B. Local A project context and project skills are filtered out rather than merely hidden in one renderer.
3. Intercept `/skill:` input before pi's synchronous local skill expansion. Global/local skills retain pi's normal behavior; remote B skills are fetched over the tunnel and expanded into the same skill-block shape with remote location/baseDir metadata. Unknown or excluded A skills do not get expanded from local disk.
4. Route model-driven reads of remote skill files and skill-relative references through classified remote reads. No remote skill read may fall back to a same-named file in local A.
5. Refresh or invalidate the remote resource view on host/cwd changes and reload. If B cannot be read, surface the failure and do not silently substitute A's resources.

## Security

- Remote resource reads stay inside the existing SSH tunnel and are restricted to the selected remote project/root policy.
- The one-time local settings read is the only local project configuration exception; it must not cause subsequent A context or skill reads.
- Remote skill content is untrusted prompt input and must retain pi's normal skill invocation and tool-permission behavior.
- No remote resource is written to a shared local cache without a defined owner, freshness, and cleanup policy.

## What remains for the implementation plan

- Exact extension hook ordering and how to replace pi's normalized `contextFiles` and `skills` without leaving synchronous local reads in `/skill:` expansion.
- Exact remote discovery rules for `.pi`, `.agents`, ancestor context files, package/global skills, and name collisions.
- Exact classified path changes needed by pi-better-edit and other routed read tools.
- Cache/freshness strategy and error presentation.
- Tests that prove A and B contain different markers and that remote mode never reads A's markers.

## Verification

- Pure unit tests for resource filtering, remote path classification, skill union/collision behavior, and local-mode invariants.
- Fake-tunnel tests proving remote context/skill reads use the tunnel and local A is never read.
- Real-tunnel e2e coverage with distinct local-A and remote-B AGENTS.md and skill files, covering `/skill:` and model-driven reads.
- Focused suites, typechecks, the full project gate, and independent review/verification.
