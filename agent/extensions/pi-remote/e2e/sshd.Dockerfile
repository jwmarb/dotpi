# pi-remote e2e sshd host (plan Task 13 + the dynamic-cwd revision's Task 9).
#
# One Dockerfile, three image tags, built by e2e/run.sh:
#
#   --build-arg REMOVE_RIPGREP=false                ->  pi-remote-e2e-sshd:rg    (the ripgrep host)
#   --build-arg REMOVE_RIPGREP=true                 ->  pi-remote-e2e-sshd:norg  (the no-rg host)
#   --build-arg REMOVE_RIPGREP=false PASSWORD_AUTH=true ->  pi-remote-e2e-sshd:pw  (the password host)
#
# The no-rg host is what exercises the GNU grep / find(1) fallbacks
# end-to-end, and the `no_search_binary` error: with ripgrep absent, the
# agent's preference order (rg -> grep/find) falls through, and a
# PI_REMOTE_SEARCH=rg pin cannot be satisfied.
#
# The pw host is the key-then-password path's live proof (plan decision:
# SSH_ASKPASS, not sshpass): PasswordAuthentication yes + UsePAM yes, the
# agent account's password set by run.sh at container start (never baked
# into a layer), and NO authorized_keys — the key attempt must fail with
# 255 so ensureMaster's askpass retry is the only way in.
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
ARG PASSWORD_AUTH=false

RUN apt-get update \
	&& apt-get install -y --no-install-recommends \
		openssh-server \
		ripgrep \
		file \
		procps \
		git \
	&& if [ "$REMOVE_RIPGREP" = "true" ]; then apt-get remove -y ripgrep; fi \
	&& rm -rf /var/lib/apt/lists/*

# The agent user, the binary landing dir, the ssh dir at 0700 (sshd
# StrictModes), and the cwd dirs the e2e moves tunnels into. sshd refuses
# locked accounts even for pubkey auth ("account is locked" — measured),
# and useradd without a password locks the account; a dummy hash unlocks
# it. On the key-only images that password can never be used
# (PasswordAuthentication is off); on the pw image run.sh replaces it with
# the real one at container start.
RUN useradd -m -s /bin/bash agent \
	&& echo 'agent:e2e-dummy-password' | chpasswd \
	&& mkdir -p /home/agent/.pi-remote/bin /home/agent/.ssh /srv/e2e /srv/e2e-dev /srv/e2e-prod \
	&& chown -R agent:agent /home/agent/.pi-remote /home/agent/.ssh /srv/e2e /srv/e2e-dev /srv/e2e-prod \
	&& chmod 700 /home/agent/.ssh /home/agent/.pi-remote/bin \
	&& ssh-keygen -A \
	&& mkdir -p /run/sshd

# The key-only hosts: non-interactive sshd (Global Constraints: key-only
# SSH). UsePAM no keeps the session path deterministic in a container with
# no systemd; every auth path a test needs is pubkey, nothing else.
# The pw host: PasswordAuthentication yes + UsePAM yes (pam_unix reads the
# shadow hash run.sh sets) — the tunnel's password retry authenticates
# through it with SSH_ASKPASS_REQUIRE=force. KbdInteractive stays off: the
# wire asks for `password`, never keyboard-interactive.
RUN set -eu; \
	if [ "$PASSWORD_AUTH" = "true" ]; then pw_auth=yes; use_pam=yes; else pw_auth=no; use_pam=no; fi; \
	printf '%s\n' \
		'Port 22' \
		'PermitRootLogin no' \
		'PubkeyAuthentication yes' \
		"PasswordAuthentication $pw_auth" \
		'KbdInteractiveAuthentication no' \
		"UsePAM $use_pam" \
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
