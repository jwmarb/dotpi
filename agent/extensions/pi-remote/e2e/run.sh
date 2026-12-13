#!/usr/bin/env bash
#
# pi-remote e2e harness (plan Tasks 13 + 14) — Docker sshd, four hosts.
#
#     bash agent/extensions/pi-remote/e2e/run.sh
#
# Builds the sshd image twice (ripgrep host + no-rg host), stands up FOUR
# containers — 127.0.0.1:2222 (rg), :2223 (norg), and Task 14's two ROUTING
# hosts :2224 (dev) / :2225 (prod), both from the rg image with their own
# remoteCwd — wires a throwaway ed25519 key and a throwaway ssh config, writes
# a temp project `.pi/settings.json` naming all four hosts, then runs the e2e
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
# mapped ports (2222–2225) and the host-key options
# (StrictHostKeyChecking=no, UserKnownHostsFile=/dev/null) for the e2e
# aliases only.
#
# Requirements: a running Docker daemon, `bun`, free ports 2222–2225, and —
# only when the agent binary is missing or the crate sources are newer —
# cargo with the musl target (`PATH="$HOME/.cargo/bin:$PATH"`: rustup is
# installed --no-modify-path on this host, see pi-remote/AGENTS.md).
set -euo pipefail

E2E_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
REPO="$(cd "$E2E_DIR/../../../.." && pwd)"

RG_CONTAINER="pi-remote-e2e-rg"
NORG_CONTAINER="pi-remote-e2e-norg"
# Task 14's two ROUTING hosts: separate containers from the `rg` image (they
# are not search hosts — the search-fallback pins stay on rg/norg), each with
# its own remoteCwd so "bash with host 'prod' runs there: its pwd is prod's
# remoteCwd" is a real assertion, not a shared-directory tautology.
DEV_CONTAINER="pi-remote-e2e-dev"
PROD_CONTAINER="pi-remote-e2e-prod"
IMAGE="pi-remote-e2e-sshd"
RG_PORT=2222
NORG_PORT=2223
DEV_PORT=2224
PROD_PORT=2225
REMOTE_CWD="/srv/e2e"
DEV_REMOTE_CWD="/srv/e2e-dev"
PROD_REMOTE_CWD="/srv/e2e-prod"
# Host names the settings name and the tests key on; the ControlPath sockets
# are machine-scoped hashes of these (lib/remote-config.ts controlPathFor).
# "ghost" is policy.test.ts's temporary host (missing remoteCwd), not a
# container — its socket is still cleaned here.
HOST_NAMES=("rg" "norg" "dev" "prod" "ghost")

TMP="$(mktemp -d /tmp/pi-remote-e2e.XXXXXX)"
# Initialized before the trap so cleanup never iterates an unset array (an
# empty-pattern pkill must not match a real pi-remote ControlPath master).
SOCKS=()

cleanup() {
	docker rm -f "$RG_CONTAINER" "$NORG_CONTAINER" "$DEV_CONTAINER" "$PROD_CONTAINER" >/dev/null 2>&1 || true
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
			for (const name of process.argv.slice(1)) console.log(m.controlPathFor({ name, remote: `agent@e2e-${name}`, remoteCwd: "/srv/e2e" }));
		})' rg norg dev prod ghost
)
if [ "${#SOCKS[@]}" -ne "${#HOST_NAMES[@]}" ]; then
	echo "error: could not compute the e2e ControlPath sockets via bun" >&2
	exit 1
fi

# Clean any state a previous crashed run left: containers, sockets, masters.
docker rm -f "$RG_CONTAINER" "$NORG_CONTAINER" "$DEV_CONTAINER" "$PROD_CONTAINER" >/dev/null 2>&1 || true
for sock in "${SOCKS[@]}"; do
	pkill -f "ControlPath=$sock" >/dev/null 2>&1 || true
	rm -f "$sock"
done

# ---------------------------------------------------------------------------
# 1. Ports: the suites' ssh config names these mapped ports; fail loudly
#    (and early) rather than silently renumber — the plan pins 2222/2223 for
#    the search hosts; Task 14's routing hosts add 2224/2225.
# ---------------------------------------------------------------------------
port_busy() { (exec 3<>"/dev/tcp/127.0.0.1/$1") 2>/dev/null; }
for port in "$RG_PORT" "$NORG_PORT" "$DEV_PORT" "$PROD_PORT"; do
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
# 3. Images: one Dockerfile, two tags — the no-rg host exercises the GNU
#    grep / find(1) fallbacks and the no_search_binary error.
# ---------------------------------------------------------------------------
echo "==> building $IMAGE:rg"
docker build -f "$E2E_DIR/sshd.Dockerfile" --build-arg REMOVE_RIPGREP=false -t "$IMAGE:rg" "$E2E_DIR"
echo "==> building $IMAGE:norg (ripgrep removed)"
docker build -f "$E2E_DIR/sshd.Dockerfile" --build-arg REMOVE_RIPGREP=true -t "$IMAGE:norg" "$E2E_DIR"

# ---------------------------------------------------------------------------
# 4. Throwaway key + ssh config (aliases e2e-rg/e2e-norg/e2e-dev/e2e-prod ->
#    mapped ports).
# ---------------------------------------------------------------------------
ssh-keygen -t ed25519 -f "$TMP/key" -N "" -C "pi-remote-e2e" >/dev/null
mkdir -p "$TMP/home/.ssh"
cat >"$TMP/home/.ssh/config" <<EOF
# Generated by e2e/run.sh — passed to every tunnel ssh via -F (the test
# files' spawn wrapper). Aliases only; no real host matches these blocks.
Host e2e-rg
  HostName 127.0.0.1
  Port $RG_PORT
  User agent
  IdentityFile $TMP/key
  IdentitiesOnly yes
  StrictHostKeyChecking no
  UserKnownHostsFile /dev/null

Host e2e-norg
  HostName 127.0.0.1
  Port $NORG_PORT
  User agent
  IdentityFile $TMP/key
  IdentitiesOnly yes
  StrictHostKeyChecking no
  UserKnownHostsFile /dev/null

Host e2e-dev
  HostName 127.0.0.1
  Port $DEV_PORT
  User agent
  IdentityFile $TMP/key
  IdentitiesOnly yes
  StrictHostKeyChecking no
  UserKnownHostsFile /dev/null

Host e2e-prod
  HostName 127.0.0.1
  Port $PROD_PORT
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
# ---------------------------------------------------------------------------
docker run -d --name "$RG_CONTAINER" -p "127.0.0.1:$RG_PORT:22" "$IMAGE:rg" >/dev/null
docker run -d --name "$NORG_CONTAINER" -p "127.0.0.1:$NORG_PORT:22" "$IMAGE:norg" >/dev/null
# Task 14's routing hosts: the `rg` image (ripgrep present — they are not
# search hosts), each with its own remoteCwd directory created below.
docker run -d --name "$DEV_CONTAINER" -p "127.0.0.1:$DEV_PORT:22" "$IMAGE:rg" >/dev/null
docker run -d --name "$PROD_CONTAINER" -p "127.0.0.1:$PROD_PORT:22" "$IMAGE:rg" >/dev/null

for pair in "$RG_CONTAINER" "$NORG_CONTAINER" "$DEV_CONTAINER" "$PROD_CONTAINER"; do
	docker cp "$TMP/key.pub" "$pair:/home/agent/.ssh/authorized_keys"
	docker exec "$pair" sh -c '
		chown agent:agent /home/agent/.ssh/authorized_keys
		chmod 600 /home/agent/.ssh/authorized_keys
		chown agent:agent /home/agent/.ssh
		chmod 700 /home/agent/.ssh
	'
done

# The routing hosts' remoteCwds: distinct directories so a host's pwd (and a
# write that lands under it) proves which host served it. chown agent:agent —
# the ssh session runs as agent.
docker exec "$DEV_CONTAINER" mkdir -p "$DEV_REMOTE_CWD"
docker exec "$DEV_CONTAINER" chown agent:agent "$DEV_REMOTE_CWD"
docker exec "$PROD_CONTAINER" mkdir -p "$PROD_REMOTE_CWD"
docker exec "$PROD_CONTAINER" chown agent:agent "$PROD_REMOTE_CWD"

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
wait_for_ssh "e2e-rg" "$RG_CONTAINER"
wait_for_ssh "e2e-norg" "$NORG_CONTAINER"
wait_for_ssh "e2e-dev" "$DEV_CONTAINER"
wait_for_ssh "e2e-prod" "$PROD_CONTAINER"
echo "==> all four sshd hosts up (127.0.0.1:$RG_PORT, :$NORG_PORT, :$DEV_PORT, :$PROD_PORT)"

# ---------------------------------------------------------------------------
# 6. Temp project: localCwd for the suites + the remoteAgent settings naming
#    the mapped hosts. The suites point the tunnel's deps.cwd here.
# ---------------------------------------------------------------------------
mkdir -p "$TMP/project/.pi" "$TMP/agent"
cat >"$TMP/project/.pi/settings.json" <<EOF
{
  "remoteAgent": {
    "default": "rg",
    "hosts": {
      "rg": { "remote": "agent@e2e-rg", "remoteCwd": "$REMOTE_CWD" },
      "norg": { "remote": "agent@e2e-norg", "remoteCwd": "$REMOTE_CWD" },
      "dev": { "remote": "agent@e2e-dev", "remoteCwd": "$DEV_REMOTE_CWD" },
      "prod": { "remote": "agent@e2e-prod", "remoteCwd": "$PROD_REMOTE_CWD" }
    }
  }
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
# The children's states files land HERE, not in the operator's live dir: the
# suite's cross-process merge assertions are about THESE children, and a reader
# that also publishes would be reading itself. 0700, like the runtime dirs.
mkdir -p "$TMP/runtime"
chmod 700 "$TMP/runtime"
export XDG_RUNTIME_DIR="$TMP/runtime"
cd "$REPO"
echo "==> bun test agent/extensions/pi-remote/e2e/"
PI_REMOTE_E2E=1 bun test agent/extensions/pi-remote/e2e/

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
