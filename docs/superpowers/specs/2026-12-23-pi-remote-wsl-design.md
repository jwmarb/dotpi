# pi-remote WSL musl build design

## Intent

On Windows, when the local musl artifact must be rebuilt and WSL is available, pi-remote should use the default WSL distribution to provision the missing build dependencies and produce the artifact instead of failing in the Windows Rust toolchain.

## Approaches

1. **Automatic WSL fallback (selected):** detect WSL only when a build is needed, provision missing dependencies in the default distro, build through the Windows mount, and place the result at the existing `deps.binFile` contract.
2. **Explicit opt-in:** add a setting or command for WSL. This is easier to control but does not satisfy the requested automatic behavior.
3. **User-local Rustup only:** avoid system package changes, but does not cover the selected system-package/musl-linker setup and can still leave a missing linker.

## Selected behavior

- Preserve the existing fresh-artifact short circuit, lazy-build trigger, shared build promise, and remote push flow.
- On `win32`, when a build is required, detect the default WSL distribution. If WSL is unavailable, retain the existing local build/error path.
- If WSL is available, use its default distro (Debian on this machine). Check for the Rust toolchain, musl target, C toolchain, and musl linker; install only missing prerequisites.
- Install system packages through `wsl.exe -u root` and `apt-get`, avoiding an interactive sudo password prompt. Use rustup for the Rust toolchain and `x86_64-unknown-linux-musl` target as the WSL user.
- Translate the Windows crate and output paths to WSL paths, build with the musl linker, and copy the resulting ELF artifact back through the `/mnt/c` Windows mount to `deps.binFile`. Do not stream binary data through the UTF-8 `runTool` stdout collector.
- Surface WSL detection, package installation, and build failures loudly through the existing tunnel failure path; do not silently fall back to a known-broken Windows build when WSL was selected.

## Constraints and non-goals

- Non-Windows behavior and remote SSH push/protocol code remain unchanged.
- The initial package-manager support is apt-based Debian/WSL; unsupported distributions fail with a clear message rather than guessing.
- No interactive password prompt, no automatic installation when the artifact is already fresh, and no binary corruption through text output.
- Unit tests use injected process effects; a live WSL build is a separate verification step after the tests pass.

## Proposed implementation boundary

Isolate WSL detection, path translation, dependency provisioning, and build execution in a focused helper, then wire it into `runSharedBuild` in `agent/extensions/lib/remote-tunnel.ts`. Add red/green tests for WSL selection, dependency installation, path/artifact handling, and failure behavior, and update the pi-remote documentation with the new Windows behavior.

## Verification

Run the focused and existing pi-remote test suites, then perform one live WSL provisioning/build and verify the resulting artifact is pushed and executed by a remote host. Report any live verification that cannot be completed.
