# GlassGames' shared Terminal Studio, as its own Tailscale machine.
#
#   docker compose up -d --build        (see docker-compose.yml and docs/hosting.md: "Without ggd host up")
#
# Co-devs `ssh studio@glassgames` and land in the studio (the web viewers on 8790 only with HUB_WEB=1). The SSH server is
# the studio's own (docker/sshd_config), over the tailnet only. What only the host's computer has (the project's tasks,
# GitHub, BuildTime, the repo mirror) comes through the bridge (src/bridge.ts).
FROM docker.io/library/node:26-slim

# git for the sources, OpenSSH for the studio's door, Tailscale for the tailnet, from Tailscale's own packages.
RUN apt-get update \
 && apt-get install -y --no-install-recommends ca-certificates curl git iptables iproute2 procps openssh-server \
 && . /etc/os-release \
 && curl -fsSL "https://pkgs.tailscale.com/stable/debian/${VERSION_CODENAME}.noarmor.gpg" -o /usr/share/keyrings/tailscale-archive-keyring.gpg \
 && curl -fsSL "https://pkgs.tailscale.com/stable/debian/${VERSION_CODENAME}.tailscale-keyring.list" -o /etc/apt/sources.list.d/tailscale.list \
 && apt-get update \
 && apt-get install -y --no-install-recommends tailscale \
 && rm -rf /var/lib/apt/lists/* \
 && rm -f /etc/ssh/ssh_host_*

# Language toolchains for a game's asset exporter (the source's command) are opt-in build arguments, none on by default:
#   docker compose build --build-arg DOTNET=1       adds the .NET 10 SDK
# Another toolchain goes in the same way: one ARG (default 0) and one RUN that installs it only when it is 1.
ARG DOTNET=0
ENV GLASSGAMES_CONFIG=/run/hub/hub.json HUB_RUNNER=/run/hub/runner.sock
RUN if [ "$DOTNET" = 1 ]; then \
      apt-get update && apt-get install -y --no-install-recommends libicu-dev && rm -rf /var/lib/apt/lists/* \
      && curl -fsSL https://dot.net/v1/dotnet-install.sh -o /tmp/dotnet-install.sh \
      && bash /tmp/dotnet-install.sh --channel 10.0 --install-dir /usr/share/dotnet \
      && ln -s /usr/share/dotnet/dotnet /usr/local/bin/dotnet && rm /tmp/dotnet-install.sh; \
    fi
ENV DOTNET_CLI_TELEMETRY_OPTOUT=1 DOTNET_NOLOGO=1

# `studio` runs the hub and every studio session; its login shell is the studio, never a shell. `builder` runs git
# and the sources' commands (code from the game's repo), through the runner: it can read no secret and reach nothing
# of the host's computer or local network (docker/entrypoint.sh).
# STUDIO_UID: on a Linux host the studio reaches the bridge through a socket that only the host user's uid may open
# (docker/compose.linux.yml sets it to that uid); node's own user gives the uid up if it holds it.
ARG STUDIO_UID=
RUN if [ -n "$STUDIO_UID" ]; then \
      case "$STUDIO_UID" in ""|*[!0-9]*) echo "STUDIO_UID must be a number" >&2; exit 1 ;; esac; \
      if [ "$STUDIO_UID" -lt 1000 ]; then echo "STUDIO_UID must be a regular user's uid (1000 or more)" >&2; exit 1; fi; \
      if getent passwd "$STUDIO_UID" >/dev/null; then userdel --remove "$(getent passwd "$STUDIO_UID" | cut -d: -f1)"; fi; \
      if getent group "$STUDIO_UID" >/dev/null; then groupdel "$(getent group "$STUDIO_UID" | cut -d: -f1)"; fi; \
      groupadd --gid "$STUDIO_UID" studio && useradd --uid "$STUDIO_UID" --gid studio --create-home --shell /app/bin/studio-shell studio; \
    else \
      useradd --create-home --shell /app/bin/studio-shell studio; \
    fi \
 && usermod --lock studio \
 && useradd --system --no-create-home --shell /usr/sbin/nologin builder \
 && mkdir -p /data /var/run/tailscale /run/hub \
 && chown studio:studio /data && chmod 750 /data

WORKDIR /app
COPY package.json ./
COPY src ./src
COPY web ./web
COPY bin ./bin
COPY docker/entrypoint.sh /usr/local/bin/hub-entrypoint
COPY docker/sshd_config /etc/ssh/sshd_config
COPY docker/pam-sshd /etc/pam.d/sshd
# The studio runs as studio, so all of /app must be readable to it. COPY keeps the context's folder modes, and a packaged
# ggd's extracted context (or a checkout made under umask 077) has 0700 folders, which hid src/studio from it.
RUN chmod -R a+rX,go-w /app \
 && chmod 755 /app/bin/studio-shell /app/bin/git-hooks/pre-receive /usr/local/bin/hub-entrypoint \
 && chmod 644 /etc/ssh/sshd_config /etc/pam.d/sshd && chown root:root /etc/ssh/sshd_config /etc/pam.d/sshd

VOLUME /data
EXPOSE 8790
ENTRYPOINT ["/usr/local/bin/hub-entrypoint"]
