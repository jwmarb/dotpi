#!/usr/bin/env bash
#
# pi-remote e2e harness (plan Tasks 13 + 14, and the dynamic-cwd revision's
# Task 9) — Docker sshd, FIVE hosts.
#
#     bash agent/extensions/pi-remote/e2e/run.sh
#
# Builds the sshd image three ways (ripgrep host + no-rg host + the password
# variant), stands up FIVE containers — 127.0.0.1:2222 (rg), :2223 (norg),
# :2224 (dev) / :2225 (prod), and the password host :2226 (pass) — wires a
# throwaway ed25519 key and a throwaway ssh config, writes a temp project
# `.pi/settings.json` as the LIST shape naming all five, then runs the e2e
# suites:
#     PI_REMOTE_E2E=1 bun test agent/extensions/pi-remote/e2e/
#
# Everything it creates is removed on every exit path (trap): containers,
# ControlPath sockets and master processes for the e2e hosts, temp dirs.
#
# Why the ssh config rides `-F` through the tunnel's injected spawn seam
# (set in the test files) instead of `$HOME/.ssh/config`: measured on this
# host (OpenSSH 10.6p2), ssh reads its per-user config from the *passwd*
# home — a temporary `$HOME` is not picked up — and the user's real
# `~/.ssh/config` is not the harness's to edit. The temp config carries the
# mapped ports (2222–2226) and the host-key options
# (StrictHostKeyChecking=no, UserKnownHostsFile=/dev/null) for the e2e
# aliases only.
#
# Why the aliases are short (`rg`, `dev`, `pass`, …): the list-shaped
# settings name each host by its TARGET's host part (decision 4), so the
# alias IS the host name the suites key on — `agent@dev` is the host "dev".
# A prefixed alias would rename every host in six suites for nothing.
#
# Requirements: a running Docker daemon, `bun`, free ports 2222–2226, and —
# only when the agent binary is missing or the crate sources are newer —
# cargo with the musl target (`PATH="$HOME/.cargo/bin:$PATH"`: rustup is
# installed --no-modify-path on this host, see pi-remote/AGENTS.md).
set -euo pipefail

E2E_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
REPO="$(cd "$E2E_DIR/../../../.." && pwd)"

RG_CONTAINER="pi-remote-e2e-rg"
NORG_CONTAINER="pi-remote-e2e-norg"
# Task 14's two ROUTING hosts: separate containers from the `rg` image (they
# are not search hosts — the search-fallback pins stay on rg/norg). Their
# /srv/e2e-dev / /srv/e2e-prod dirs (created by the image) are what the cwd
# suites move a tunnel into — the dynamic base is per-host process memory
# now, so the dirs are the destinations, not configuration.
DEV_CONTAINER="pi-remote-e2e-dev"
PROD_CONTAINER="pi-remote-e2e-prod"
# The password host (Task 9): the pw image variant, NO authorized_keys — the
# key attempt fails 255 and ensureMaster's askpass retry is the only way in.
PASS_CONTAINER="pi-remote-e2e-pass"
IMAGE="pi-remote-e2e-sshd"
RG_PORT=2222
NORG_PORT=2223
DEV_PORT=2224
PROD_PORT=2225
PASS_PORT=2226
# The password the settings carry and run.sh sets on the pass container at
# start (never baked into an image layer). Throwaway by construction.
PASS_PASSWORD="e2e-pass"
# Host names the settings name and the tests key on; the ControlPath sockets
# are machine-scoped hashes of these (lib/remote-config.ts controlPathFor).
# "ghost" is policy.test.ts's temporary host (its seed cwd does not exist),
# not a container — its socket is still cleaned here.
HOST_NAMES=("rg" "norg" "dev" "prod" "pass" "ghost")

TMP="$(mktemp -d "${TMPDIR:-/tmp}/pi-remote-e2e.XXXXXX")"
# Initialized before the trap so cleanup never iterates an unset array (an
# empty-pattern pkill must not match a real pi-remote ControlPath master).
SOCKS=()

cleanup() {
	docker rm -f "$RG_CONTAINER" "$NORG_CONTAINER" "$DEV_CONTAINER" "$PROD_CONTAINER" "$PASS_CONTAINER" >/dev/null 2>&1 || true
	local sock
	for sock in "${SOCKS[@]}"; do
		# The harness owns these masters (its own test processes are the only
		# riders), so tearing them down here is safe — the production "never
		# -O exit a shared master" rule is about live pi sessions.
		pkill -f "ControlPath=$sock" >/dev/null 2>&1 || true
		rm -f "$sock"
	done
	rm -rf "$TMP"
}
trap cleanup EXIT
trap 'exit 130' INT
trap 'exit 143' TERM

command -v bun >/dev/null 2>&1 || { echo "error: bun is required" >&2; exit 1; }
if ! docker info >/dev/null 2>&1; then
	echo "error: the Docker daemon is not reachable" >&2
	exit 1
fi

# The ControlPath sockets the suites will create (fnv1a8 of the ssh targets —
# W5: the target is the identity, and ghost shares rg's), so stale sockets from
# a crashed run — and this run's own — are cleaned.
mapfile -t SOCKS < <(
	cd "$REPO" &&
		bun -e 'import("./agent/extensions/lib/remote-config.ts").then((m) => {
			for (const name of process.argv.slice(1)) console.log(m.controlPathFor({ name, target: `agent@${name}` }));
		})' rg norg dev prod pass ghost
)
if [ "${#SOCKS[@]}" -ne "${#HOST_NAMES[@]}" ]; then
	echo "error: could not compute the e2e ControlPath sockets via bun" >&2
	exit 1
fi

# Clean any state a previous crashed run left: containers, sockets, masters.
docker rm -f "$RG_CONTAINER" "$NORG_CONTAINER" "$DEV_CONTAINER" "$PROD_CONTAINER" "$PASS_CONTAINER" >/dev/null 2>&1 || true
for sock in "${SOCKS[@]}"; do
	pkill -f "ControlPath=$sock" >/dev/null 2>&1 || true
	rm -f "$sock"
done

# ---------------------------------------------------------------------------
# 1. Ports: the suites' ssh config names these mapped ports; fail loudly
#    (and early) rather than silently renumber — the plan pins 2222/2223 for
#    the search hosts; Task 14's routing hosts add 2224/2225; Task 9's
#    password host adds 2226.
# ---------------------------------------------------------------------------
port_busy() { (exec 3<>"/dev/tcp/127.0.0.1/$1") 2>/dev/null; }
for port in "$RG_PORT" "$NORG_PORT" "$DEV_PORT" "$PROD_PORT" "$PASS_PORT"; do
	if port_busy "$port"; then
		echo "error: 127.0.0.1:$port is already occupied — free it (ss -ltnp 'sport = :$port') and rerun" >&2
		exit 1
	fi
done

# ---------------------------------------------------------------------------
# 2. The agent binary: rebuild only when missing or stale (the tunnel's
#    buildIfStale rule: crate sources newer than the artifact).
# ---------------------------------------------------------------------------
BIN="$REPO/agent/extensions/pi-remote/bin/pi-remote-agent"
RUST="$REPO/agent/extensions/pi-remote/rust"
if [ ! -x "$BIN" ] || [ -n "$(find "$RUST/Cargo.toml" "$RUST/src" -type f -newer "$BIN" -print -quit 2>/dev/null)" ]; then
	echo "==> building pi-remote-agent (missing or crate sources newer than the artifact)"
	# rustup lives in ~/.cargo/bin and is not on PATH (measured, Task 5).
	export PATH="$HOME/.cargo/bin:$PATH"
	(cd "$RUST" && cargo build --release --target x86_64-unknown-linux-musl)
	mkdir -p "$(dirname "$BIN")"
	cp "$RUST/target/x86_64-unknown-linux-musl/release/pi-remote-agent" "$BIN"
else
	echo "==> agent binary current ($BIN)"
fi

# ---------------------------------------------------------------------------
# 3. Images: one Dockerfile, three tags — the no-rg host exercises the GNU
#    grep / find(1) fallbacks and the no_search_binary error; the pw host is
#    the key-then-password path's live proof.
# ---------------------------------------------------------------------------
echo "==> building $IMAGE:rg"
docker build -f "$E2E_DIR/sshd.Dockerfile" --build-arg REMOVE_RIPGREP=false -t "$IMAGE:rg" "$E2E_DIR"
echo "==> building $IMAGE:norg (ripgrep removed)"
docker build -f "$E2E_DIR/sshd.Dockerfile" --build-arg REMOVE_RIPGREP=true -t "$IMAGE:norg" "$E2E_DIR"
echo "==> building $IMAGE:pw (password auth, no authorized_keys)"
docker build -f "$E2E_DIR/sshd.Dockerfile" --build-arg REMOVE_RIPGREP=false --build-arg PASSWORD_AUTH=true -t "$IMAGE:pw" "$E2E_DIR"

# ---------------------------------------------------------------------------
# 4. Throwaway key + ssh config (aliases rg/norg/dev/prod/pass -> mapped
#    ports). The alias IS the host name: the list settings name each host by
#    its target's host part.
# ---------------------------------------------------------------------------
ssh-keygen -t ed25519 -f "$TMP/key" -N "" -C "pi-remote-e2e" >/dev/null
mkdir -p "$TMP/home/.ssh"
cat >"$TMP/home/.ssh/config" <<EOF
# Generated by e2e/run.sh — passed to every tunnel ssh via -F (the test
# files' spawn wrapper). Aliases only; no real host matches these blocks.
Host rg
  HostName 127.0.0.1
  Port $RG_PORT
  User agent
  IdentityFile $TMP/key
  IdentitiesOnly yes
  StrictHostKeyChecking no
  UserKnownHostsFile /dev/null

Host norg
  HostName 127.0.0.1
  Port $NORG_PORT
  User agent
  IdentityFile $TMP/key
  IdentitiesOnly yes
  StrictHostKeyChecking no
  UserKnownHostsFile /dev/null

Host dev
  HostName 127.0.0.1
  Port $DEV_PORT
  User agent
  IdentityFile $TMP/key
  IdentitiesOnly yes
  StrictHostKeyChecking no
  UserKnownHostsFile /dev/null

Host prod
  HostName 127.0.0.1
  Port $PROD_PORT
  User agent
  IdentityFile $TMP/key
  IdentitiesOnly yes
  StrictHostKeyChecking no
  UserKnownHostsFile /dev/null

Host pass
  HostName 127.0.0.1
  Port $PASS_PORT
  User agent
  IdentityFile $TMP/key
  IdentitiesOnly yes
  StrictHostKeyChecking no
  UserKnownHostsFile /dev/null
EOF
chmod 600 "$TMP/home/.ssh/config"
SSH_CONFIG="$TMP/home/.ssh/config"

# ---------------------------------------------------------------------------
# 5. Containers + authorized_keys (0600, owner agent — sshd StrictModes).
#    The pass container gets NO authorized_keys: its key attempt must fail.
# ---------------------------------------------------------------------------
docker run -d --name "$RG_CONTAINER" -p "127.0.0.1:$RG_PORT:22" "$IMAGE:rg" >/dev/null
docker run -d --name "$NORG_CONTAINER" -p "127.0.0.1:$NORG_PORT:22" "$IMAGE:norg" >/dev/null
# Task 14's routing hosts: the `rg` image (ripgrep present — they are not
# search hosts). The image creates their /srv/e2e-* cwd dirs.
docker run -d --name "$DEV_CONTAINER" -p "127.0.0.1:$DEV_PORT:22" "$IMAGE:rg" >/dev/null
docker run -d --name "$PROD_CONTAINER" -p "127.0.0.1:$PROD_PORT:22" "$IMAGE:rg" >/dev/null
docker run -d --name "$PASS_CONTAINER" -p "127.0.0.1:$PASS_PORT:22" "$IMAGE:pw" >/dev/null

for pair in "$RG_CONTAINER" "$NORG_CONTAINER" "$DEV_CONTAINER" "$PROD_CONTAINER"; do
	docker cp "$TMP/key.pub" "$pair:/home/agent/.ssh/authorized_keys"
	docker exec "$pair" sh -c '
		chown agent:agent /home/agent/.ssh/authorized_keys
		chmod 600 /home/agent/.ssh/authorized_keys
		chown agent:agent /home/agent/.ssh
		chmod 700 /home/agent/.ssh
	'
done

# The password host: set the real password at container start (the image's
# dummy hash only unlocked the account). chpasswd writes the shadow entry;
# sshd reads it at auth time — no reload needed.
docker exec "$PASS_CONTAINER" sh -c "echo 'agent:$PASS_PASSWORD' | chpasswd"

wait_for_ssh() { # $1 = alias, $2 = container name
	local alias="$1" container="$2" i
	for i in $(seq 1 60); do
		if ssh -F "$SSH_CONFIG" -o BatchMode=yes -o ConnectTimeout=3 "agent@$alias" true >/dev/null 2>&1; then
			return 0
		fi
		sleep 0.5
	done
	echo "error: sshd in $container never became reachable (alias $alias); last log lines:" >&2
	docker logs --tail 20 "$container" >&2 || true
	return 1
}

# The password host has no key to wait with — sshd listening on the port IS
# the readiness signal (the suites' startAll is the real auth proof).
wait_for_port() { # $1 = port, $2 = container name
	local port="$1" container="$2" i
	for i in $(seq 1 60); do
		if (exec 3<>"/dev/tcp/127.0.0.1/$port") 2>/dev/null; then
			return 0
		fi
		sleep 0.5
	done
	echo "error: sshd in $container never opened 127.0.0.1:$port; last log lines:" >&2
	docker logs --tail 20 "$container" >&2 || true
	return 1
}

wait_for_ssh "rg" "$RG_CONTAINER"
wait_for_ssh "norg" "$NORG_CONTAINER"
wait_for_ssh "dev" "$DEV_CONTAINER"
wait_for_ssh "prod" "$PROD_CONTAINER"
wait_for_port "$PASS_PORT" "$PASS_CONTAINER"
echo "==> all five sshd hosts up (127.0.0.1:$RG_PORT, :$NORG_PORT, :$DEV_PORT, :$PROD_PORT, :$PASS_PORT)"

# ---------------------------------------------------------------------------
# 6. Temp project: localCwd for the suites + the remoteAgent settings as the
#    LIST (Task 9): first element is the primary, `user:password@host` is the
#    password host. The suites point the tunnel's deps.cwd here.
# ---------------------------------------------------------------------------
mkdir -p "$TMP/project/.pi" "$TMP/agent"
cat >"$TMP/project/.pi/settings.json" <<EOF
{
  "remoteAgent": [
    "agent@rg",
    "agent@norg",
    "agent@dev",
    "agent@prod",
    "agent:$PASS_PASSWORD@pass"
  ]
}
EOF

# ---------------------------------------------------------------------------
# 7. The suites. PI_CODING_AGENT_DIR keeps every agent-dir write (logs, the
#    vendored copy's store) inside the temp dir; the suites also self-defend
#    if it is somehow unset.
# ---------------------------------------------------------------------------
export PI_REMOTE_E2E=1
export PI_CODING_AGENT_DIR="$TMP/agent"
export PI_REMOTE_E2E_PROJECT="$TMP/project"
export PI_REMOTE_E2E_SSH_CONFIG="$SSH_CONFIG"
# The environment axis (plan 2026-12-13): a configured `remoteAgent` now starts
# LOCAL (decision 1 — no settings key). The six suites keep their REMOTE premise
# by switching environment, not by a settings key: PI_REMOTE_ENV seeds every
# child's slot at its first read (lib/remote-env.ts's lazy init, validated at
# initEnv). e2e/env.test.ts clears it for the local-first pin and restores it
# per test; multi-host's pi children get their OWN host's value (bootChild),
# since each child's config names only its own.
export PI_REMOTE_ENV=dev
# The children's states files land HERE, not in the operator's live dir: the
# suite's cross-process merge assertions are about THESE children, and a reader
# that also publishes would be reading itself. 0700, like the runtime dirs.
mkdir -p "$TMP/runtime"
chmod 700 "$TMP/runtime"
export XDG_RUNTIME_DIR="$TMP/runtime"
cd "$REPO"
echo "==> bun test agent/extensions/pi-remote/e2e/"
if [ $# -gt 0 ]; then
  PI_REMOTE_E2E=1 bun test "$@"
else
  PI_REMOTE_E2E=1 bun test agent/extensions/pi-remote/e2e/
fi

# Every child's states file is swept by the read that finds its pid dead. The
# last read in the suite may predate the last child's exit, so sweep once more
# here, then assert the dir is empty: a leftover means the liveness sweep stopped
# working, and nothing else in the suite would show it.
bun -e 'const m = await import("./agent/extensions/lib/tunnel-states.ts"); m.readMergedTunnelStates(m.tunnelStatesDir());' >/dev/null
states="$TMP/runtime/pi-remote/tunnels"
if [ -n "$(ls -A "$states" 2>/dev/null)" ]; then
	echo "error: $states is not empty — a states file outlived its pid" >&2
	ls -A "$states" >&2
	exit 1
fi
echo "==> $states is empty (every child's file swept)"
