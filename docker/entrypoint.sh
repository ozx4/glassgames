#!/bin/sh
# Start the hub's machine as root, then hand everything else to unprivileged users:
#   - a firewall: of the owner's Mac only the bridge's port, for the studio user; builds reach no local network;
#   - the bridge's token, readable by the studio user alone;
#   - the runner (src/runner.ts), which runs git and the sources' commands as `builder` and keeps each source's
#     checkout a clone of the read-only mirror;
#   - Tailscale, then the studio's door (OpenSSH, docker/sshd_config: the tailnet only, the studio user only), then the
#     web server, if asked for, as `studio`.
set -eu
STUDIO=$(id -u studio)
BUILDER=$(id -u builder)

# ---------- the firewall: refuse unless allowed; fail closed ----------
HOST_IPS="$(getent ahostsv4 host.docker.internal | awk '{print $1}' | sort -u)"
if [ -z "$HOST_IPS" ]; then
  echo "host.docker.internal doesn't resolve: not starting without the firewall (see docker-compose.yml extra_hosts)." >&2
  exit 1
fi
# The live streams hub.json names on other machines (shared.live, "host:port"): the only ports of the tailnet the studio
# may open a connection to. A stream on this machine (127.0.0.1, the default) needs none.
LIVE_PORTS="$(node -e '
  const c = JSON.parse(require("fs").readFileSync("/root/secrets/hub.json", "utf8"));
  for (const t of (c.shared && c.shared.live) || []) {
    const m = /^(.*):([0-9]{1,5})$/.exec(String(t));
    if (m && !/^(127\.|localhost$|\[?::1\]?$)/.test(m[1]) && +m[2] > 0 && +m[2] < 65536) console.log(m[2]);
  }' 2>/dev/null | sort -u || true)"
iptables -F OUTPUT
# Nothing here opens the door to itself: a connection to the machine's own tailnet address goes out over lo, and Tailscale
# names that address as the machine's owner (found in review, and live: tailscaled's own INPUT chain, added later and
# first, accepts it, so the refusal has to be on the way out, a chain tailscaled leaves alone).
iptables -A OUTPUT -o lo -p tcp --dport 22 -j REJECT
iptables -A OUTPUT -o lo -j ACCEPT
iptables -A OUTPUT -m conntrack --ctstate ESTABLISHED,RELATED -j ACCEPT
# Names, from the container's own resolvers only.
for ns in $(awk '/^nameserver/{print $2}' /etc/resolv.conf | grep -v ':'); do
  iptables -A OUTPUT -d "$ns" -p udp --dport 53 -j ACCEPT
  iptables -A OUTPUT -d "$ns" -p tcp --dport 53 -j ACCEPT
done
# The tailnet: tailscaled itself (root), Tailscale's DNS, and for the studio only the live streams' ports. Nothing else here
# opens a connection to the tailnet's other machines: in a tailnet as Tailscale sets it up all of them are reachable, and
# the studio's machine is its owner's (found in review, 2026-12-12). Replies to the door's sessions are ESTABLISHED above.
iptables -A OUTPUT -o tailscale0 -d 100.100.100.100 -p udp --dport 53 -j ACCEPT
iptables -A OUTPUT -o tailscale0 -d 100.100.100.100 -p tcp --dport 53 -j ACCEPT
for port in $LIVE_PORTS; do iptables -A OUTPUT -o tailscale0 -p tcp --dport "$port" -m owner --uid-owner "$STUDIO" -j ACCEPT; done
iptables -A OUTPUT -o tailscale0 -m owner --uid-owner "$BUILDER" -j REJECT
iptables -A OUTPUT -o tailscale0 -m owner --uid-owner "$STUDIO" -j REJECT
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
# In: the door (SSH, port 22) answers on the tailnet alone. Docker publishes no port of this machine, but another
# container on its network could still try; that, and anything not from tailscale0, is refused.
# Not over loopback either: a connection to the machine's own tailnet address arrives on lo, and nothing here has a reason
# to open the door to itself (found in review: the builder could have, as the machine's owner). At most 16 connections at
# once from one address (new ones refused; where the kernel has connlimit). The logs are appended to, so the cap below
# can empty them in place.
iptables -F INPUT
iptables -A INPUT -i lo -p tcp --dport 22 -j REJECT
iptables -A INPUT -i lo -j ACCEPT
iptables -A INPUT -p tcp --dport 22 -i tailscale0 -m conntrack --ctstate NEW -m connlimit --connlimit-above 16 --connlimit-mask 32 -j REJECT || echo "No connlimit in this kernel: the door has no per-address limit." >&2
iptables -A INPUT -p tcp --dport 22 -i tailscale0 -j ACCEPT
iptables -A INPUT -p tcp --dport 22 -j REJECT
if ! ip6tables -L OUTPUT >/dev/null 2>&1; then
  # No IPv6 firewall: then no IPv6 at all (docker-compose.yml turns it off).
  if ip -6 -o addr show scope global 2>/dev/null | grep -v ' tailscale' | grep -q inet6; then
    echo "IPv6 is on but can't be firewalled: not starting." >&2
    exit 1
  fi
else
  ip6tables -F OUTPUT
  ip6tables -A OUTPUT -o lo -p tcp --dport 22 -j REJECT
  ip6tables -A OUTPUT -o lo -j ACCEPT
  ip6tables -A OUTPUT -m conntrack --ctstate ESTABLISHED,RELATED -j ACCEPT
  ip6tables -A OUTPUT -o tailscale0 -d fd7a:115c:a1e0::53 -p udp --dport 53 -j ACCEPT
  ip6tables -A OUTPUT -o tailscale0 -d fd7a:115c:a1e0::53 -p tcp --dport 53 -j ACCEPT
  for port in $LIVE_PORTS; do ip6tables -A OUTPUT -o tailscale0 -p tcp --dport "$port" -m owner --uid-owner "$STUDIO" -j ACCEPT; done
  ip6tables -A OUTPUT -o tailscale0 -m owner --uid-owner "$BUILDER" -j REJECT
  ip6tables -A OUTPUT -o tailscale0 -m owner --uid-owner "$STUDIO" -j REJECT
  ip6tables -A OUTPUT -o tailscale0 -j ACCEPT
  ip6tables -A OUTPUT -p udp -m owner --uid-owner 0 -j ACCEPT
  for net in fc00::/7 fe80::/10 ::ffff:0:0/96; do ip6tables -A OUTPUT -d "$net" -j REJECT; done
  ip6tables -F INPUT
  ip6tables -A INPUT -i lo -p tcp --dport 22 -j REJECT
  ip6tables -A INPUT -i lo -j ACCEPT
  ip6tables -A INPUT -p tcp --dport 22 -i tailscale0 -m conntrack --ctstate NEW -m connlimit --connlimit-above 16 --connlimit-mask 128 -j REJECT || echo "No connlimit in this kernel (IPv6): the door has no per-address limit." >&2
  ip6tables -A INPUT -p tcp --dport 22 -i tailscale0 -j ACCEPT
  ip6tables -A INPUT -p tcp --dport 22 -j REJECT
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
# The logs keep their last 5 MB or so (a busy door writes a few lines per connection): a full one moves to .1.
( while sleep 300; do for f in /var/log/hub/*.log; do [ "$(stat -c %s "$f" 2>/dev/null || echo 0)" -gt 5242880 ] && cp "$f" "$f.1" && : > "$f"; done; done ) &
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

# ---------- Tailscale, then the studio's door ----------
if [ "${HUB_TAILSCALE:-1}" = 1 ]; then
  # Kernel networking, so the door and the hub see each person's own tailnet address (that's how they know who it
  # is); the container needs NET_ADMIN and /dev/net/tun.
  if [ ! -c /dev/net/tun ]; then
    echo "No /dev/net/tun: run with cap_add NET_ADMIN and devices /dev/net/tun (see docker-compose.yml)." >&2
    exit 1
  fi
  # Its state in its own volume, root's alone.
  install -d -o root -g root -m 700 /var/lib/tailscale
  tailscaled --state=/var/lib/tailscale/tailscaled.state --socket=/var/run/tailscale/tailscaled.sock >>/var/log/hub/tailscaled.log 2>&1 &
  for _ in $(seq 1 50); do [ -S /var/run/tailscale/tailscaled.sock ] && break; sleep 0.2; done
  # The door asks it who is connecting: the studio user may use its socket; the builder may not.
  chgrp studio /var/run/tailscale/tailscaled.sock
  chmod 660 /var/run/tailscale/tailscaled.sock
  # By default it is an ordinary machine of the person who signs it in (no tag, so no tailnet policy is needed). TS_TAGS
  # (tag:a,tag:b) makes it a tagged machine instead, for a tailnet whose policy names the tag. --reset makes `up` the
  # whole truth, so a changed tag set, or a machine that ran Tailscale SSH before, isn't refused ("requires mentioning
  # all non-default flags"), and Tailscale SSH is off: the door below is the studio's own.
  # Checked here too, not only by ggd: they are split into words below, and compose passes them straight through.
  case "${TS_HOSTNAME:-glassgames}" in *[!a-z0-9-]*|-*|"") echo "bad TS_HOSTNAME: ${TS_HOSTNAME:-}" >&2; exit 1 ;; esac
  case "${TS_TAGS:-}" in *[!a-z0-9:,-]*) echo "bad TS_TAGS: $TS_TAGS" >&2; exit 1 ;; esac
  TS_UP="--reset --hostname=${TS_HOSTNAME:-glassgames}"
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

  # The door: its host keys live with the machine's Tailscale state (root's alone), so they outlive the container and
  # are the ones Tailscale SSH used here before, if it did; one is made the first time.
  install -d -o root -g root -m 700 /var/lib/tailscale/ssh
  [ -s /var/lib/tailscale/ssh/ssh_host_ed25519_key ] || ssh-keygen -q -t ed25519 -N "" -C glassgames -f /var/lib/tailscale/ssh/ssh_host_ed25519_key
  install -d -o root -g root -m 755 /run/sshd
  /usr/sbin/sshd -t
  ( while :; do /usr/sbin/sshd -D -e >>/var/log/hub/sshd.log 2>&1; sleep 2; done ) &
fi

# The team works in the Terminal Studio (its door is the SSH server above); the web viewers are off unless HUB_WEB=1.
# Without Tailscale nobody can be identified, so the web server stays off then too; the container waits, for trying
# the studio with `docker exec -it -u studio <container> node /app/src/studio/app.ts --as LOGIN --role ROLE`.
if [ "${HUB_WEB:-0}" != 1 ] || [ "${HUB_TAILSCALE:-1}" != 1 ]; then
  exec setpriv --reuid=studio --regid=studio --init-groups sleep infinity
fi

# The hub's web server, as the studio user (setpriv: no shell in between, since that user's shell is the studio).
exec setpriv --reuid=studio --regid=studio --init-groups --reset-env \
  env PATH=/usr/local/bin:/usr/bin:/bin HOME=/home/studio GLASSGAMES_CONFIG=/run/hub/hub.json HUB_RUNNER=/run/hub/runner.sock \
  node /app/src/server.ts --config /run/hub/hub.json
