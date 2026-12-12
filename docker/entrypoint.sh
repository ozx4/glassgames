#!/bin/sh
# Start the hub's machine as root, then hand everything else to unprivileged users:
#   - a firewall: of the owner's Mac only the bridge's port, for the studio user; builds reach no local network;
#   - the bridge's token, readable by the studio user alone;
#   - the runner (src/runner.ts), which runs git and the sources' commands as `builder` and keeps each source's
#     checkout a clone of the read-only mirror;
#   - Tailscale with its SSH (the studio's door), then the web server, if asked for, as `studio`.
set -eu
STUDIO=$(id -u studio)
BUILDER=$(id -u builder)

# ---------- the firewall: refuse unless allowed; fail closed ----------
HOST_IPS="$(getent ahostsv4 host.docker.internal | awk '{print $1}' | sort -u)"
if [ -z "$HOST_IPS" ]; then
  echo "host.docker.internal doesn't resolve: not starting without the firewall (see docker-compose.yml extra_hosts)." >&2
  exit 1
fi
iptables -F OUTPUT
iptables -A OUTPUT -o lo -j ACCEPT
iptables -A OUTPUT -m conntrack --ctstate ESTABLISHED,RELATED -j ACCEPT
# Names, from the container's own resolvers only.
for ns in $(awk '/^nameserver/{print $2}' /etc/resolv.conf | grep -v ':'); do
  iptables -A OUTPUT -d "$ns" -p udp --dport 53 -j ACCEPT
  iptables -A OUTPUT -d "$ns" -p tcp --dport 53 -j ACCEPT
done
# The tailnet, except for builds (the owner's other machines are on it).
iptables -A OUTPUT -o tailscale0 -m owner --uid-owner "$BUILDER" -j REJECT
iptables -A OUTPUT -o tailscale0 -j ACCEPT
for ip in $HOST_IPS; do
  iptables -A OUTPUT -d "$ip" -p tcp --dport "${BRIDGE_PORT:-8791}" -m owner --uid-owner "$STUDIO" -j ACCEPT
  iptables -A OUTPUT -d "$ip" -j REJECT
done
# tailscaled (root) may talk WireGuard to peers on the local network; nothing else goes there.
iptables -A OUTPUT -p udp -m owner --uid-owner 0 -j ACCEPT
for net in 10.0.0.0/8 172.16.0.0/12 192.168.0.0/16 169.254.0.0/16 100.64.0.0/10; do
  iptables -A OUTPUT -d "$net" -j REJECT
done
# What's left is the internet (Tailscale's servers, package feeds for builds).
if ! ip6tables -L OUTPUT >/dev/null 2>&1; then
  # No IPv6 firewall: then no IPv6 at all (docker-compose.yml turns it off).
  if ip -6 -o addr show scope global 2>/dev/null | grep -v ' tailscale' | grep -q inet6; then
    echo "IPv6 is on but can't be firewalled: not starting." >&2
    exit 1
  fi
else
  ip6tables -F OUTPUT
  ip6tables -A OUTPUT -o lo -j ACCEPT
  ip6tables -A OUTPUT -m conntrack --ctstate ESTABLISHED,RELATED -j ACCEPT
  ip6tables -A OUTPUT -o tailscale0 -m owner --uid-owner "$BUILDER" -j REJECT
  ip6tables -A OUTPUT -o tailscale0 -j ACCEPT
  ip6tables -A OUTPUT -p udp -m owner --uid-owner 0 -j ACCEPT
  for net in fc00::/7 fe80::/10 ::ffff:0:0/96; do ip6tables -A OUTPUT -d "$net" -j REJECT; done
fi

# ---------- the secrets: mounted where only root can look (/root is 0700), copied once for the studio user ----------
mkdir -p /run/hub
chmod 755 /run/hub
if [ -d /root/secrets/bridge-token ]; then
  echo "No bridge token: data/bridge.token is missing on the host (ggd bridge install makes it)." >&2
  exit 1
fi
if [ -s /root/secrets/bridge-token ]; then
  install -o studio -g studio -m 400 /root/secrets/bridge-token /run/hub/bridge-token
fi
# The config names the team's logins and roles: the studio user reads it; builds (code from the game's repo) can't.
# It's a copy, so a change to docker/hub.json takes effect when the container restarts.
# (A file missing on the host is mounted as an empty folder: -f tells the two apart.)
if [ ! -f /root/secrets/hub.json ] || [ ! -s /root/secrets/hub.json ]; then
  echo "No hub config: write docker/hub.json (from docker/hub.example.json); it is mounted at /root/secrets/hub.json." >&2
  exit 1
fi
install -o root -g studio -m 440 /root/secrets/hub.json /run/hub/hub.json
# The studio's own data (ideas, comments, presence, caches): the studio user's alone, whatever mode a volume came with.
chown studio:studio /data
chmod 750 /data

# ---------- the runner, and each source's checkout ----------
# Everything root makes lives in folders root owns, never under /data (the studio user's): no link there can steer it.
install -d -o root -g root -m 755 /var/lib/hub /var/lib/hub/src /var/log/hub
SYNC=""
for name in ${HUB_SYNC:-example-game}; do
  case "$name" in *[!A-Za-z0-9._-]*|.*) echo "bad HUB_SYNC name: $name" >&2; exit 1 ;; esac
  # The checkout's folder is the builder's; its parent is root's, so the builder can't swap it for a link.
  install -d -o builder -g builder -m 755 "/var/lib/hub/src/$name"
  SYNC="$SYNC --sync /mirror/$name=/var/lib/hub/src/$name"
done
# The runner, started again if it ever stops; the hub waits for its socket.
# shellcheck disable=SC2086
( while :; do node /app/src/runner.ts --socket /run/hub/runner.sock --user builder --group studio --allow /var/lib/hub/src --allow /tmp --allow /app $SYNC >>/var/log/hub/runner.log 2>&1; sleep 2; done ) &
for _ in $(seq 1 50); do [ -S /run/hub/runner.sock ] && break; sleep 0.2; done

# ---------- Tailscale and its SSH ----------
if [ "${HUB_TAILSCALE:-1}" = 1 ]; then
  # Kernel networking, so the door and the hub see each person's own tailnet address (that's how they know who it
  # is); the container needs NET_ADMIN and /dev/net/tun.
  if [ ! -c /dev/net/tun ]; then
    echo "No /dev/net/tun: run with cap_add NET_ADMIN and devices /dev/net/tun (see docker-compose.yml)." >&2
    exit 1
  fi
  # Its state in its own volume, root's alone.
  install -d -o root -g root -m 700 /var/lib/tailscale
  tailscaled --state=/var/lib/tailscale/tailscaled.state --socket=/var/run/tailscale/tailscaled.sock >/var/log/hub/tailscaled.log 2>&1 &
  for _ in $(seq 1 50); do [ -S /var/run/tailscale/tailscaled.sock ] && break; sleep 0.2; done
  # The door asks it who is connecting: the studio user may use its socket; the builder may not.
  chgrp studio /var/run/tailscale/tailscaled.sock
  chmod 660 /var/run/tailscale/tailscaled.sock
  # TS_TAGS (tag:a,tag:b) makes it a tagged machine; --reset makes `up` the whole truth, so a changed tag set or a
  # restart with different settings isn't refused ("requires mentioning all non-default flags").
  # Checked here too, not only by ggd: they are split into words below, and compose passes them straight through.
  case "${TS_HOSTNAME:-glassgames}" in *[!a-z0-9-]*|-*|"") echo "bad TS_HOSTNAME: ${TS_HOSTNAME:-}" >&2; exit 1 ;; esac
  case "${TS_TAGS:-}" in *[!a-z0-9:,-]*) echo "bad TS_TAGS: $TS_TAGS" >&2; exit 1 ;; esac
  TS_UP="--reset --hostname=${TS_HOSTNAME:-glassgames} --ssh"
  [ -z "${TS_TAGS:-}" ] || TS_UP="$TS_UP --advertise-tags=${TS_TAGS}"
  # The key is read from a file only root can see; once the machine is signed in, its state is kept.
  # Without a key, `tailscale up` prints "To authenticate, visit: URL" and waits: into this log (stderr too), where
  # `ggd host up` finds the link and opens it.
  # shellcheck disable=SC2086
  if [ -s /root/secrets/ts-authkey ]; then
    tailscale up --auth-key="file:/root/secrets/ts-authkey" $TS_UP 2>&1
  else
    tailscale up $TS_UP 2>&1
  fi
fi

# The team works in the Terminal Studio (its door is Tailscale SSH, above); the web viewers are off unless HUB_WEB=1.
# Without Tailscale nobody can be identified, so the web server stays off then too; the container waits, for trying
# the studio with `docker exec -it -u studio <container> node /app/src/studio/app.ts --as LOGIN --role ROLE`.
if [ "${HUB_WEB:-0}" != 1 ] || [ "${HUB_TAILSCALE:-1}" != 1 ]; then
  exec setpriv --reuid=studio --regid=studio --init-groups sleep infinity
fi

# The hub's web server, as the studio user (setpriv: no shell in between, since that user's shell is the studio).
exec setpriv --reuid=studio --regid=studio --init-groups --reset-env \
  env PATH=/usr/local/bin:/usr/bin:/bin HOME=/home/studio GLASSGAMES_CONFIG=/run/hub/hub.json HUB_RUNNER=/run/hub/runner.sock \
  node /app/src/server.ts --config /run/hub/hub.json
