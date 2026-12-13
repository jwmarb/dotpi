# pi-remote e2e sshd host (plan Task 13).
#
# One Dockerfile, two image tags, built by e2e/run.sh:
#
#   --build-arg REMOVE_RIPGREP=false  ->  pi-remote-e2e-sshd:rg    (the ripgrep host)
#   --build-arg REMOVE_RIPGREP=true   ->  pi-remote-e2e-sshd:norg  (the no-rg host)
#
# The no-rg host is what exercises the GNU grep / find(1) fallbacks
# end-to-end, and the `no_search_binary` error: with ripgrep absent, the
# agent's preference order (rg -> grep/find) falls through, and a
# PI_REMOTE_SEARCH=rg pin cannot be satisfied.
#
# Ruling (measured): `git` is installed beyond the plan's package list
# (openssh-server ripgrep file procps) because the e2e known tree must be a
# real git repository for ripgrep 16 to apply .gitignore at all — an empty
# `.git` directory does not trigger it (measured on rg 16.0.0), and the
# agent's search args are fixed (`--no-config`, no `--no-require-git`). The
# plan's own test names pin ".gitignore" behaviour, so the tree needs
# `git init` on the remote.
FROM debian:bookworm-slim

ARG REMOVE_RIPGREP=false

RUN apt-get update \
	&& apt-get install -y --no-install-recommends \
		openssh-server \
		ripgrep \
		file \
		procps \
		git \
	&& if [ "$REMOVE_RIPGREP" = "true" ]; then apt-get remove -y ripgrep; fi \
	&& rm -rf /var/lib/apt/lists/*

# The agent user (key-only login), the binary landing dir, the ssh dir at
# 0700 (sshd StrictModes), and the remoteCwd the e2e settings name.
# sshd refuses locked accounts even for pubkey auth ("account is locked" —
# measured), and useradd without a password locks the account; a dummy hash
# unlocks it. The password can never be used: PasswordAuthentication is off.
RUN useradd -m -s /bin/bash agent \
	&& echo 'agent:e2e-dummy-password' | chpasswd \
	&& mkdir -p /home/agent/.pi-remote/bin /home/agent/.ssh /srv/e2e \
	&& chown -R agent:agent /home/agent/.pi-remote /home/agent/.ssh /srv/e2e \
	&& chmod 700 /home/agent/.ssh /home/agent/.pi-remote/bin \
	&& ssh-keygen -A \
	&& mkdir -p /run/sshd

# Pubkey-only, non-interactive sshd (Global Constraints: key-only SSH).
# UsePAM no keeps the session path deterministic in a container with no
# systemd; every auth path a test needs is pubkey, nothing else.
RUN printf '%s\n' \
		'Port 22' \
		'PermitRootLogin no' \
		'PubkeyAuthentication yes' \
		'PasswordAuthentication no' \
		'KbdInteractiveAuthentication no' \
		'UsePAM no' \
		'X11Forwarding no' \
		'PrintMotd no' \
		'AcceptEnv LANG LC_*' \
		> /etc/ssh/sshd_config

EXPOSE 22

# -e: logs to stderr, which is `docker logs` — the harness reads failures
# from there when a readiness probe times out.
#
# The supervisor loop (Task 14): sshd is NOT pid 1, so a test can kill the
# sshd daemon alone (`pkill -x sshd` inside the container) and the loop
# restarts it within ~1 s — the container (and everything else in it,
# including the pushed agent binary) survives. That is what the multi-host
# failure-isolation test needs: "kill dev's sshd" must be a daemon kill the
# tunnel's own backoff reconnect recovers from, not a container teardown.
# With sshd healthy the loop is inert — one extra shell, no behaviour change
# for the search-fallback hosts.
CMD ["sh", "-c", "while :; do /usr/sbin/sshd -D -e; sleep 1; done"]