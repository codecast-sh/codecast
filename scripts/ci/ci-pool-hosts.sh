#!/usr/bin/env bash
# Codecast's CI pool: the Linux hosts in codecast's AWS account (045275879943, us-west-2) that run codecast's own CI
# (plan pl-1157). Hosts are found by their tag codecast-role=ci-pool (CI_POOL_ROLE=<role> for an experiment's own
# hosts); nothing here touches any other instance.
# The pool controller (packages/convex/convex/ciPool.ts) starts and stops them; this script builds and prepares them.
#
#   ci-pool-hosts.sh ls                          the pool: name, id, market, type, state, address
#   ci-pool-hosts.sh launch <name> [--on-demand] [--subnet <id>] [--type <instance type>]
#                                                one more host from the launch template (spot unless --on-demand); a
#                                                type or zone unlike the others' is a fallback when theirs has no capacity
#   ci-pool-hosts.sh setup <name|all>            the CI layout on a running host (idempotent)
#   ci-pool-hosts.sh register <name>             the codecast daemon on it: cast hosts add + provision --idle 0, then clean, then cast hosts rm
#   ci-pool-hosts.sh clean <name>                remove every personal login provisioning or the daemon put on it
#   ci-pool-hosts.sh image <name>                capture a prepared host as the template's image (new hosts boot ready)
#   ci-pool-hosts.sh ready <name>                seconds since the instance's last start until the host answers ready
#
# The layout matches Union's own CI hosts (union-mobile outreach/scripts/ci/own-ci-hosts.sh) name for name, so the
# generic runner (`cast ci run`, ct-103160) runs on both unchanged: one run user `ownci-s<slot>` per slot (home wiped by
# every run), each slot's network namespace `ownci-netns@<slot>` (its own loopback, the internet through NAT, and of the
# host only the CI Postgres on 5440), the CI Postgres (16 + pgvector) as cluster `ownci` owned by `owncipg`, git pinned
# at /opt/ownci/git, bun pinned at /opt/ownci/bun/<version>, the repo's bare mirror at /srv/ownci/mirror.git, and every
# CI unit in ownci.slice. The `ci` role is /etc/codecast-ci/pool.json beside the EC2 tags.
#
# A host type with instance-store NVMe (the template's c6id) runs CI on it: at every boot `ownci-nvme` formats it when it
# comes up empty (a stop and start always hands back an empty one) and mounts it under /home, so every slot user's home
# (its checkouts, node_modules, bun cache) lives on it, with ubuntu's own home bound back from the root disk
# (/var/lib/ownci/ubuntu-home, where the daemon's identity persists). The mirror and the CI Postgres cluster run from
# NVMe copies of their root-disk seeds; `setup` refreshes those seeds, so an image captured after it boots current. A
# type without instance storage keeps all of it on the root disk.
set -euo pipefail
REGION=us-west-2
TEMPLATE=codecast-ci-pool
REPO=codecast-sh/codecast
KEY="${CI_POOL_KEY:-$HOME/.codecast/ci-pool/id_ed25519}"
ROLE="${CI_POOL_ROLE:-ci-pool}"
# Default subnets, one per zone: a stopped spot host keeps its zone, so spreading the pool spreads spot capacity.
SUBNETS=(subnet-04dc0d1c4446683e1 subnet-0a57b108a26f12c73 subnet-0ef798f1fde9b04ec subnet-0ee4a9aa3da0c338b)
SG=sg-0bf30f2b739021774
# actions/cache's store, shared by every pool host and surviving a stop (instance-store NVMe does not): the runner reads
# it from pool.json and signs with the instance role codecast-ci-pool-host (S3 get/put/list on this bucket only; the
# slots' namespaces cannot reach instance metadata). Entries expire after 7 days (the bucket's lifecycle rule).
CACHE_BUCKET=codecast-ci-cache-045275879943
GIT_VERSION=2.56.1
BUN_VERSION=1.4.4
# What each download must hash to, as its publisher lists it (git: sha256sums.asc, bun and node: SHASUMS256.txt).
# A version and its sum move together.
GIT_SHA256=f0b0bf89264b9bd2e1c640363e7529643989da76281600473c50745cd34a607f
BUN_SHA256=bf8ccbfb2b0b80159e0f9a6d15c55317add8077534dbc6130a3edb52fccb395c
# test-mobile and test-electron run on setup-node 22: the runner puts /opt/ownci/node/22/bin first on their PATH.
# Every other job gets /opt/ownci/node/default (22 too), as GitHub's image puts a current node on every job: a slot
# user cannot follow /usr/local/bin/node into ubuntu's home, and Ubuntu's own /usr/bin/node 18 has no global crypto.
NODE_VERSION=22.12.0
NODE_SHA256=22982235e1b71fa8850f82edd09cdae7e3f32df1764a9ec298c72d25ef2c164f
# A run's memory ceiling, all CI units together; auto leaves 6 GB of the host to the daemon and the OS.
CI_MEMORY_MAX="${CI_MEMORY_MAX:-auto}"
export AWS_PAGER=""
ec2() { aws ec2 "$@" --region "$REGION" --output json; }

pool_json() {
  ec2 describe-instances --filters Name=tag:codecast-role,Values="$ROLE" Name=instance-state-name,Values=pending,running,stopping,stopped \
    | jq '[.Reservations[].Instances[] | {name: ((.Tags // [])[] | select(.Key=="Name") | .Value), id: .InstanceId, type: .InstanceType,
      market: (.InstanceLifecycle // "on-demand"), state: .State.Name, ip: (.PublicIpAddress // ""), zone: .Placement.AvailabilityZone,
      launched: .LaunchTime}] | sort_by(.name)'
}
field_of() { pool_json | jq -r --arg n "$1" --arg f "$2" '.[] | select(.name==$n) | .[$f]' | head -1; }
ip_of() { local ip; ip=$(field_of "$1" ip); [ -n "$ip" ] || { echo "$1 is not running (ci-pool-hosts.sh ls)" >&2; exit 1; }; echo "$ip"; }
ssh_opts=(-i "$KEY" -o BatchMode=yes -o ConnectTimeout=10 -o StrictHostKeyChecking=accept-new -o UserKnownHostsFile="$HOME/.codecast/ci-pool/known_hosts")
# The script (stdin) is copied to a file on the host and run with stdin closed, so apt or git cannot swallow the rest.
on() { ssh "${ssh_opts[@]}" "ubuntu@$(ip_of "$1")" 'f=$(mktemp); cat > "$f"; bash "$f" </dev/null; rc=$?; rm -f "$f"; exit $rc'; }

# Every personal credential a provisioned host can carry: the logins `cast hosts provision` pushes (remote/agentAuth.ts
# AGENT_AUTH_SOURCES and TOOL_AUTH_SOURCES, gcloud), the Claude login, provider keys and Claude settings env, and the
# Claude account pool the host's daemon syncs for its owner. A CI host holds none of them; its runs get per-job secrets.
# Its "ci:" reservation (isCiReservation) stops each of them from coming back. The daemon's own codecast identity
# (~/.codecast/config.json, hook-token) stays: without it the host is not a device.
CREDENTIAL_PATHS='.codex/auth.json .grok/auth.json .gemini/oauth_creds.json .gemini/google_accounts.json .pi/agent/auth.json
  .local/share/opencode/auth.json .config/gh/hosts.yml .config/cloudflare/config/default.json .wrangler/config/default.toml
  .convex/config.json .aws/config .aws/credentials .railway/config.json .fly/config.yml .local/share/com.vercel.cli/auth.json
  .config/netlify/config.json .supabase/access-token .config/stripe/config.toml .expo/state.json .kube/config .npmrc .netrc
  .pgpass .git-credentials .config/gcloud .claude/.credentials.json .codecast/agent-auth-origin.json .codecast/cc-accounts.json
  .codecast/cc-launch.json .codecast/cc-fleet .codecast/cc-fleet.env .codecast/cc-store .codecast/cc-token-*.env
  .codecast/provider-keys.json .codecast/mirrored-claude-env.json'
# Shell that removes them under one home, printing each removal. With `key` also the host's git device key, which a
# clone must not share with its source.
wipe_script() {
  printf 'cd %s || exit 0
for p in %s; do for f in $p; do [ -e "$f" ] && rm -rf -- "$f" && echo "removed ~/$f"; done; done; true
' "$1" "$(echo $CREDENTIAL_PATHS)"
  [ "${2:-}" = key ] && printf 'for f in .codecast/git/id_ed25519 .codecast/git/id_ed25519.pub; do [ -e "$f" ] && rm -f -- "$f" && echo "removed ~/$f"; done
'
  return 0
}

clean() {
  local n=$1
  echo "== $n clean"
  wipe_script /home/ubuntu | on "$n"
}

launch() {
  local name=$1; shift; local market=spot subnet="" type=""
  while [ $# -gt 0 ]; do case $1 in --on-demand) market=on-demand ;; --subnet) subnet=$2; shift ;; --type) type=$2; shift ;; *) echo "unknown option $1" >&2; exit 2 ;; esac; shift; done
  [ -z "$(field_of "$name" id)" ] || { echo "$name already exists: $(field_of "$name" id)" >&2; exit 1; }
  if [ -z "$subnet" ]; then subnet=${SUBNETS[$(( $(pool_json | jq length) % ${#SUBNETS[@]} ))]}; fi
  # Persistent with stop: an interruption stops the host (its disk and caches stay), and a later start asks again.
  # (bash 3.2 under set -u refuses an empty array, so the spot option is a plain word pair.)
  local spot_flag=--no-dry-run spot_value=""
  if [ "$market" = spot ]; then spot_flag=--instance-market-options; spot_value='MarketType=spot,SpotOptions={SpotInstanceType=persistent,InstanceInterruptionBehavior=stop}'; fi
  ec2 run-instances --launch-template "LaunchTemplateName=$TEMPLATE,Version=\$Default" $spot_flag ${spot_value:+"$spot_value"} ${type:+--instance-type "$type"} \
    --iam-instance-profile Name=codecast-ci-pool-host \
    --network-interfaces "DeviceIndex=0,SubnetId=$subnet,Groups=$SG,AssociatePublicIpAddress=true,DeleteOnTermination=true" \
    --tag-specifications "ResourceType=instance,Tags=[{Key=Name,Value=$name},{Key=codecast-role,Value=$ROLE},{Key=codecast-ci-repo,Value=$REPO},{Key=codecast-ci-market,Value=$market},{Key=managed-by,Value=codecast}]" \
    --client-token "$name-$(date +%s)" | jq -r '.Instances[0] | "\(.InstanceId) \(.InstanceLifecycle // "on-demand") \(.Placement.AvailabilityZone)"'
}

setup_one() {
  local n=$1
  echo "== $n setup"
  { printf 'HOST_NAME=%s\nREPO=%s\nGIT_VERSION=%s\nBUN_VERSION=%s\nNODE_VERSION=%s\nGIT_SHA256=%s\nBUN_SHA256=%s\nNODE_SHA256=%s\nCI_MEMORY_MAX=%s\nCACHE_BUCKET=%s\n' "$n" "$REPO" "$GIT_VERSION" "$BUN_VERSION" "$NODE_VERSION" "$GIT_SHA256" "$BUN_SHA256" "$NODE_SHA256" "$CI_MEMORY_MAX" "$CACHE_BUCKET"; cat <<'EOF'
set -euo pipefail
export DEBIAN_FRONTEND=noninteractive NEEDRESTART_MODE=l
apt_get() { sudo -E apt-get -o Dpkg::Options::=--force-confold "$@" >/dev/null; }
# A download kept only when it hashes to the sum named here: fetch_checked <url> <sha256> <file>.
fetch_checked() {
  curl -fsSL --proto '=https' --proto-redir '=https' -o "$3" "$1"
  echo "$2  $3" | sha256sum -c --quiet - || { rm -f "$3"; echo "$1 does not hash to $2" >&2; return 1; }
}
# One run at a time per 24 GB, as on Union's hosts (checkSlot.ts); a 32 GB host has one slot.
SLOTS=$(( $(awk '/MemTotal/{print $2}' /proc/meminfo) / (24*1024*1024) )); [ "$SLOTS" -lt 1 ] && SLOTS=1
SLOT_IDS=$(seq 0 $((SLOTS - 1)))
[ "$CI_MEMORY_MAX" = auto ] && CI_MEMORY_MAX="$(( $(awk '/MemTotal/{print $2}' /proc/meminfo) / 1024 / 1024 - 6 ))G"

need=""
for p in build-essential curl jq unzip zstd tmux xvfb sqlite3 git rsync iptables util-linux libcurl4-openssl-dev libexpat1-dev zlib1g-dev libssl-dev \
  postgresql-16 postgresql-16-pgvector; do dpkg -s "$p" >/dev/null 2>&1 || need="$need $p"; done
if [ -n "$need" ]; then
  had_main=$({ pg_lsclusters -h 2>/dev/null || true; } | awk '$1==16 && $2=="main"' | wc -l)
  apt_get update -qq; apt_get install -y -qq $need
  # The package's own 16/main is not wanted: CI's cluster is `ownci` on 5440, nothing listens on 5432.
  if [ "$had_main" = 0 ] && pg_lsclusters -h | awk '$1==16 && $2=="main"' | grep -q .; then sudo pg_dropcluster --stop 16 main; fi
fi
# GitHub's image has no sshfs, and cli tests expect its absence; provisioning installs it (register purges it again).
dpkg -s sshfs >/dev/null 2>&1 && apt_get purge -y -qq sshfs
# Ubuntu empties /tmp at boot unless told otherwise; a stopped and started CI host keeps its /tmp for 30 days.
echo 'd /tmp 1777 root root 30d' | sudo tee /etc/tmpfiles.d/tmp.conf >/dev/null

# Users: the CI cluster's owner (no login, no home) and one run user per slot (home wiped by every run).
id owncipg >/dev/null 2>&1 || sudo useradd --system -U -M -d /nonexistent -s /usr/sbin/nologin owncipg
for s in $SLOT_IDS; do
  id "ownci-s$s" >/dev/null 2>&1 || sudo useradd -U -M -d "/home/ownci-s$s" -s /bin/bash "ownci-s$s"
  # A full name, as GitHub's runner user has: git refuses to commit with an empty ident name.
  sudo usermod -c "ownci-s$s" "ownci-s$s"
  sudo mkdir -p "/home/ownci-s$s" && sudo chown "ownci-s$s:ownci-s$s" "/home/ownci-s$s" && sudo chmod 700 "/home/ownci-s$s"
done

# The mirror every run clones from (the repo is public: no key on the host reaches GitHub for it).
sudo mkdir -p /srv/ownci && sudo chown ubuntu:ubuntu /srv/ownci && chmod 755 /srv/ownci
[ -d /srv/ownci/mirror.git ] || git clone -q --bare "https://github.com/$REPO.git" /srv/ownci/mirror.git
git -C /srv/ownci/mirror.git config gc.auto 0
git -C /srv/ownci/mirror.git fetch -q origin '+refs/heads/main:refs/heads/main'
chmod -R a+rX /srv/ownci/mirror.git

# git as GitHub's ubuntu-24.04 image has it (the host's own git stays Ubuntu's), and bun as the repo pins it.
if [ "$(/opt/ownci/git/bin/git version 2>/dev/null)" != "git version $GIT_VERSION" ]; then
  tmp=$(mktemp -d)
  fetch_checked "https://mirrors.edge.kernel.org/pub/software/scm/git/git-$GIT_VERSION.tar.xz" "$GIT_SHA256" "$tmp/git.tar.xz"
  tar -xJ -C "$tmp" -f "$tmp/git.tar.xz"
  (cd "$tmp/git-$GIT_VERSION" && make -s -j"$(nproc)" prefix=/opt/ownci/git NO_GETTEXT=1 NO_TCLTK=1 NO_PERL=1 NO_PYTHON=1 NO_RUST=1 all >/dev/null \
    && sudo make -s prefix=/opt/ownci/git NO_GETTEXT=1 NO_TCLTK=1 NO_PERL=1 NO_PYTHON=1 NO_RUST=1 install >/dev/null)
  rm -rf "$tmp"
fi
# Re-provision even an existing version: older runners populated this directory
# from the network without checking the archive.
install_bun() {
  local BUN_VERSION=$1 BUN_SHA256=$2 tmp bin="/opt/ownci/bun/$1/bin"
  tmp=$(mktemp -d)
  fetch_checked "https://github.com/oven-sh/bun/releases/download/bun-v$BUN_VERSION/bun-linux-x64.zip" "$BUN_SHA256" "$tmp/bun.zip"
  unzip -q "$tmp/bun.zip" -d "$tmp"
  sudo install -D -m 755 "$tmp/bun-linux-x64/bun" "$bin/bun"
  sudo ln -sfn bun "$bin/bunx"
  rm -rf "$tmp"
}
install_bun "$BUN_VERSION" "$BUN_SHA256"
install_bun 1.5.0 a88270d43012c3dd0bf41f1977af753851c383b179c889ae1dba822c43533b8e
sudo ln -sf "/opt/ownci/bun/$BUN_VERSION/bin/bun" /usr/local/bin/bun
if [ "$(/opt/ownci/node/22/bin/node --version 2>/dev/null)" != "v$NODE_VERSION" ]; then
  tmp=$(mktemp -d)
  fetch_checked "https://nodejs.org/dist/v$NODE_VERSION/node-v$NODE_VERSION-linux-x64.tar.xz" "$NODE_SHA256" "$tmp/node.tar.xz"
  tar -xJ -C "$tmp" -f "$tmp/node.tar.xz"
  sudo rm -rf /opt/ownci/node/22 && sudo mkdir -p /opt/ownci/node && sudo mv "$tmp/node-v$NODE_VERSION-linux-x64" /opt/ownci/node/22
  sudo chown -R root:root /opt/ownci/node/22 && rm -rf "$tmp"
fi
sudo ln -sfn 22 /opt/ownci/node/default
# test-electron's Chromium sandbox needs unprivileged user namespaces, which Ubuntu 24.04's AppArmor refuses by default.
echo 'kernel.apparmor_restrict_unprivileged_userns = 0' | sudo tee /etc/sysctl.d/91-ownci-userns.conf >/dev/null
sudo sysctl -q -p /etc/sysctl.d/91-ownci-userns.conf

# Each slot's network namespace: its own loopback, the internet through NAT (no link-local, so no instance metadata,
# and no private ranges but the VPC resolver), 127.0.0.1:5440 forwarded to the CI cluster, and from the host side
# nothing but 5440. The slot's user is refused all networking in the host's own namespace.
resolver=$(awk '/^nameserver/{print $2; exit}' /run/systemd/resolve/resolv.conf)
sudo mkdir -p /etc/ownci
printf 'nameserver %s\noptions edns0 trust-ad\n' "$resolver" | sudo tee /etc/ownci/resolv.conf >/dev/null
printf '[safe]\n\tdirectory = /srv/ownci/mirror.git\n[advice]\n\tdetachedHead = false\n' | sudo install -m 644 -o root -g root /dev/stdin /etc/ownci/gitconfig
echo 'net.ipv4.ip_forward = 1' | sudo tee /etc/sysctl.d/90-ownci.conf >/dev/null
sudo tee /usr/local/sbin/ownci-netns >/dev/null <<'SCRIPT'
#!/bin/bash
# ownci-netns <slot>: the network namespace a CI slot's job steps run in (ci-pool-hosts.sh).
set -euo pipefail
n=$1; ns=ownci-s$n; h=ownci-h$n; p=ownci-p$n; user=ownci-s$n
host_ip=10.211.$n.1; ns_ip=10.211.$n.2; net=10.211.$n.0/30
wan=$(ip route show default | awk '{print $5; exit}')
resolver=$(awk '/^nameserver/{print $2; exit}' /etc/ownci/resolv.conf)
sysctl -qw net.ipv4.ip_forward=1
[ -e /run/netns/$ns ] || ip netns add $ns
if ! ip link show $h >/dev/null 2>&1; then ip link add $h type veth peer name $p; ip link set $p netns $ns; fi
ip addr replace $host_ip/30 dev $h; ip link set $h up
nsx() { ip netns exec $ns "$@"; }
nsx ip link set lo up; nsx ip addr replace $ns_ip/30 dev $p; nsx ip link set $p up
nsx ip route replace default via $host_ip
nsx sysctl -qw net.ipv4.conf.all.route_localnet=1
# A run's sixteen runners share this namespace, as one runner has a VM on GitHub: ephemeral ports (every connect and
# listen(0) of all of them) start above the fixed ports tests take (per-runner bases from 4901, 9222, 41000-42999),
# so one runner's sockets never land on a port another runner's test is about to claim.
nsx sysctl -qw net.ipv4.ip_local_port_range="49152 60999"
sysctl -qw net.ipv6.conf.$h.disable_ipv6=1
nsx sysctl -qw net.ipv6.conf.$p.disable_ipv6=1
nsx iptables -t nat -C OUTPUT -d 127.0.0.1 -p tcp --dport 5440 -j DNAT --to-destination $host_ip:5440 2>/dev/null \
  || nsx iptables -t nat -A OUTPUT -d 127.0.0.1 -p tcp --dport 5440 -j DNAT --to-destination $host_ip:5440
nsx iptables -t nat -C POSTROUTING -o $p -j MASQUERADE 2>/dev/null || nsx iptables -t nat -A POSTROUTING -o $p -j MASQUERADE
chain() { iptables -N "$1" 2>/dev/null || iptables -F "$1"; }
chain OWNCI-IN-$n
iptables -A OWNCI-IN-$n -p tcp --dport 5440 -j ACCEPT
iptables -A OWNCI-IN-$n -j REJECT
iptables -C INPUT -i $h -j OWNCI-IN-$n 2>/dev/null || iptables -I INPUT -i $h -j OWNCI-IN-$n
chain OWNCI-FWD-$n
for proto in udp tcp; do iptables -A OWNCI-FWD-$n -d "$resolver" -p $proto --dport 53 -j ACCEPT; done
for d in 169.254.0.0/16 10.0.0.0/8 172.16.0.0/12 192.168.0.0/16 100.64.0.0/10 127.0.0.0/8 224.0.0.0/4; do iptables -A OWNCI-FWD-$n -d $d -j REJECT; done
iptables -A OWNCI-FWD-$n -o "$wan" -j ACCEPT
iptables -A OWNCI-FWD-$n -j REJECT
iptables -C FORWARD -i $h -j OWNCI-FWD-$n 2>/dev/null || iptables -I FORWARD -i $h -j OWNCI-FWD-$n
chain OWNCI-TO-$n
iptables -A OWNCI-TO-$n -m conntrack --ctstate ESTABLISHED,RELATED -j ACCEPT
iptables -A OWNCI-TO-$n -j REJECT
iptables -C FORWARD -o $h -j OWNCI-TO-$n 2>/dev/null || iptables -I FORWARD -o $h -j OWNCI-TO-$n
iptables -t nat -C POSTROUTING -s $net -o "$wan" -j MASQUERADE 2>/dev/null || iptables -t nat -A POSTROUTING -s $net -o "$wan" -j MASQUERADE
for c in INPUT FORWARD; do ip6tables -C $c -i $h -j REJECT 2>/dev/null || ip6tables -I $c -i $h -j REJECT; done
for t in iptables ip6tables; do $t -C OUTPUT -m owner --uid-owner $user -j REJECT 2>/dev/null || $t -I OUTPUT -m owner --uid-owner $user -j REJECT; done
for t in iptables ip6tables; do
  $t -N OWNCI-PG-OUT 2>/dev/null || $t -F OWNCI-PG-OUT
  $t -A OWNCI-PG-OUT -m conntrack --ctstate ESTABLISHED,RELATED -j ACCEPT
  $t -A OWNCI-PG-OUT -j REJECT
  $t -C OUTPUT -m owner --uid-owner owncipg -j OWNCI-PG-OUT 2>/dev/null || $t -I OUTPUT -m owner --uid-owner owncipg -j OWNCI-PG-OUT
done
SCRIPT
sudo chmod 755 /usr/local/sbin/ownci-netns
sudo tee /etc/systemd/system/ownci-netns@.service >/dev/null <<'UNIT'
[Unit]
Description=Codecast CI: network namespace and firewall for slot %i
After=network-online.target
Wants=network-online.target
Before=postgresql@16-ownci.service
[Service]
Type=oneshot
RemainAfterExit=yes
ExecStart=/usr/local/sbin/ownci-netns %i
[Install]
WantedBy=multi-user.target
UNIT
sudo systemctl daemon-reload
for s in $SLOT_IDS; do sudo systemctl enable -q "ownci-netns@$s.service"; sudo systemctl restart "ownci-netns@$s.service"; done

# The CI Postgres: 16 with pgvector, marked trusted so a run's own non-superuser role can create it, as on GitHub.
f=/usr/share/postgresql/16/extension/vector.control
sudo grep -q '^trusted' "$f" || echo 'trusted = true' | sudo tee -a "$f" >/dev/null
echo 'd /run/ownci-pg 0750 owncipg owncipg -' | sudo tee /etc/tmpfiles.d/ownci-pg.conf >/dev/null
sudo systemd-tmpfiles --create /etc/tmpfiles.d/ownci-pg.conf
pg_lsclusters -h | awk '$1==16 && $2=="ownci"' | grep -q . || sudo pg_createcluster -u owncipg -p 5440 16 ownci >/dev/null
conf=/etc/postgresql/16/ownci
listen="127.0.0.1"; hba="local all owncipg peer"
for s in $SLOT_IDS; do listen="$listen,10.211.$s.1"; hba="$hba"$'\n'"host all +ownci_slot$s 10.211.$s.2/32 scram-sha-256"; done
printf '%s\n' "$hba" | sudo tee $conf/pg_hba.conf >/dev/null
sudo sed -i "s|^#\?listen_addresses.*|listen_addresses = '$listen'|" $conf/postgresql.conf
sudo sed -i "s|^#\?unix_socket_directories.*|unix_socket_directories = '/run/ownci-pg'|" $conf/postgresql.conf
sudo sed -i "s|^#\?external_pid_file.*|external_pid_file = '/run/ownci-pg/16-ownci.pid'|" $conf/postgresql.conf
sudo sed -i "s|^#\?max_connections.*|max_connections = $(( 100 * SLOTS + 3 ))|" $conf/postgresql.conf
sudo mkdir -p /etc/systemd/system/postgresql@16-ownci.service.d
{
  echo '[Unit]'
  echo 'After=ownci-nvme.service'
  for s in $SLOT_IDS; do echo "After=ownci-netns@$s.service"; echo "Wants=ownci-netns@$s.service"; done
  printf '%s\n' '[Service]' 'PIDFile=/run/ownci-pg/16-ownci.pid' 'ProtectHome=yes' 'PrivateTmp=yes' 'NoNewPrivileges=yes' \
    'InaccessiblePaths=-/run/postgresql' 'ProtectSystem=strict' \
    'ReadWritePaths=/var/lib/postgresql/16/ownci /run/ownci-pg /var/log/postgresql'
} | sudo tee /etc/systemd/system/postgresql@16-ownci.service.d/ownci.conf >/dev/null
sudo systemctl daemon-reload
sudo systemctl enable -q postgresql@16-ownci
sudo systemctl restart postgresql@16-ownci
for s in $SLOT_IDS; do
  printf "DO \$\$ BEGIN IF NOT EXISTS (SELECT FROM pg_roles WHERE rolname = 'ownci_slot%s') THEN CREATE ROLE ownci_slot%s NOLOGIN NOINHERIT; END IF; END \$\$;\nALTER ROLE ownci_slot%s NOLOGIN NOCREATEDB NOSUPERUSER NOCREATEROLE;\n" "$s" "$s" "$s" \
    | sudo -u owncipg psql -q -h /run/ownci-pg -p 5440 -d postgres
done

# Every CI unit on the host sits in ownci.slice: one memory cap for all of it, and CPU and IO weights ten times the
# default 100, so on a host that also runs agent sessions CI gets the cores and the disk when both want them (Union's
# own-ci-hosts.sh gives its CI slice the same); with nothing else on the host the weights change nothing.
printf '%s\n' '[Unit]' "Description=Codecast CI runs" '[Slice]' 'MemoryAccounting=yes' "MemoryMax=$CI_MEMORY_MAX" 'CPUWeight=1000' 'IOWeight=1000' \
  | sudo tee /etc/systemd/system/ownci.slice >/dev/null
sudo systemctl daemon-reload
# Applied to a running slice too (a run in it keeps going).
sudo systemctl set-property --runtime ownci.slice CPUWeight=1000 IOWeight=1000

# The host's `ci` role and the runner's secrets file (root only; filled by the runner's setup, ct-103160).
sudo mkdir -p /etc/codecast-ci && sudo chmod 755 /etc/codecast-ci
printf '{"role":"ci","pool":"codecast-ci","repo":"%s","branch":"main","lanes":["linux"],"host":"%s","slots":%s,"cache":"s3://%s"}\n' "$REPO" "$HOST_NAME" "$SLOTS" "$CACHE_BUCKET" | sudo tee /etc/codecast-ci/pool.json >/dev/null
[ -f /etc/codecast-ci/env ] || sudo install -m 600 -o root -g root /dev/null /etc/codecast-ci/env

# A backstop behind the pool controller: if nothing has run here for 45 minutes (no CI unit, no login, no keepalive
# touched in /run/codecast-ci/keepalive) and the host has been up as long, it powers off. EC2 turns that into a stop.
# The controller stops idle hosts after CI_POOL_IDLE_MINUTES (default 5); this only catches a controller that stopped running.
sudo tee /usr/local/sbin/codecast-ci-idle >/dev/null <<'SCRIPT'
#!/bin/bash
set -euo pipefail
LIMIT=$((45 * 60))
# Busy is recorded before anything else: a run that ends before the 45th minute of uptime still counts from its end.
[ "$(systemctl show -p TasksCurrent --value ownci.slice 2>/dev/null || echo 0)" -gt 0 ] 2>/dev/null && { touch /run/codecast-ci-busy; exit 0; }
[ -n "$(who)" ] && { touch /run/codecast-ci-busy; exit 0; }
last=$(( $(date +%s) - $(awk '{print int($1)}' /proc/uptime) ))
for f in /run/codecast-ci-busy /run/codecast-ci/keepalive; do [ -e "$f" ] && { m=$(stat -c %Y "$f"); [ "$m" -gt "$last" ] && last=$m; }; done
[ $(( $(date +%s) - last )) -ge "$LIMIT" ] || exit 0
logger -t codecast-ci-idle "no CI work for 45 minutes: powering off"
systemctl poweroff
SCRIPT
sudo chmod 755 /usr/local/sbin/codecast-ci-idle
printf '%s\n' '[Unit]' 'Description=Codecast CI: power off after 45 idle minutes' '[Service]' 'Type=oneshot' 'ExecStart=/usr/local/sbin/codecast-ci-idle' \
  | sudo tee /etc/systemd/system/codecast-ci-idle.service >/dev/null
printf '%s\n' '[Unit]' 'Description=Codecast CI idle check' '[Timer]' 'OnBootSec=5min' 'OnUnitActiveSec=1min' '[Install]' 'WantedBy=timers.target' \
  | sudo tee /etc/systemd/system/codecast-ci-idle.timer >/dev/null
sudo mkdir -p /run/codecast-ci && sudo chmod 1777 /run/codecast-ci
echo 'd /run/codecast-ci 1777 root root -' | sudo tee /etc/tmpfiles.d/codecast-ci.conf >/dev/null
sudo systemctl daemon-reload
sudo systemctl enable -q --now codecast-ci-idle.timer

# Instance-store NVMe under everything CI writes (see the header). The unit runs before cloud-init and every login, so
# nothing writes ubuntu's home before it is bound back; whatever fails, ubuntu's home is bound (the trap), so a host
# never comes up without its ssh keys.
sudo tee /usr/local/sbin/ownci-nvme >/dev/null <<'SCRIPT'
#!/bin/bash
# ownci-nvme: at boot, the instance-store NVMe (when the type has one) under /home, the mirror and the CI Postgres.
set -euo pipefail
M=/mnt/ownci; UBUNTU_HOME=/var/lib/ownci/ubuntu-home
bind_ubuntu() { [ -d $UBUNTU_HOME ] || return 0; mkdir -p /home/ubuntu; mountpoint -q /home/ubuntu || mount --bind $UBUNTU_HOME /home/ubuntu; }
trap bind_ubuntu EXIT
disk=""
# Only a type with instance storage (c6id, c8id, m5d, i4i...) waits for its disk to appear.
if [[ "$(cat /sys/devices/virtual/dmi/id/product_name 2>/dev/null)" =~ ^([a-z]+[0-9]+[a-z]*d[a-z]*|i[0-9][a-z]*)\. ]]; then
  for _ in $(seq 60); do
    for b in /sys/block/nvme*n1; do grep -q "Instance Storage" "$b/device/model" 2>/dev/null && { disk=/dev/${b##*/}; break; }; done
    [ -n "$disk" ] && break; sleep 0.5
  done
fi
[ -n "$disk" ] || exit 0
mkdir -p $M
if ! mountpoint -q $M; then
  [ "$(blkid -o value -s LABEL "$disk" 2>/dev/null)" = ownci ] || mkfs.ext4 -q -F -L ownci -m 0 -E lazy_itable_init=1,lazy_journal_init=1,nodiscard "$disk"
  mount -o noatime "$disk" $M
fi
install -d -m 755 $M/home
mountpoint -q /home || mount --bind $M/home /home
bind_ubuntu
getent passwd | awk -F: '$1 ~ /^ownci-s[0-9]+$/ {print $1, $6}' | while read -r u h; do [ -d "$h" ] || install -d -m 700 -o "$u" -g "$u" "$h"; done
for d in /srv/ownci/mirror.git /var/lib/postgresql/16/ownci; do
  [ -d "$d" ] && ! mountpoint -q "$d" || continue
  [ -d "$M$d" ] || { mkdir -p "$(dirname "$M$d")"; rm -rf "$M$d.tmp"; cp -a "$d" "$M$d.tmp"; mv "$M$d.tmp" "$M$d"; }
  mount --bind "$M$d" "$d"
done
SCRIPT
sudo chmod 755 /usr/local/sbin/ownci-nvme
printf '%s\n' '[Unit]' 'Description=Codecast CI: instance-store NVMe under /home, the mirror and the CI Postgres' 'DefaultDependencies=no' \
  'After=systemd-remount-fs.service' 'Before=local-fs.target cloud-init-local.service postgresql@16-ownci.service shutdown.target' \
  'Conflicts=shutdown.target' '[Service]' 'Type=oneshot' 'RemainAfterExit=yes' 'ExecStart=/usr/local/sbin/ownci-nvme' '[Install]' 'WantedBy=local-fs.target' \
  | sudo tee /etc/systemd/system/ownci-nvme.service >/dev/null
sudo systemctl daemon-reload
sudo systemctl enable -q ownci-nvme.service
if [ ! -d /var/lib/ownci/ubuntu-home ]; then
  # Once per host: ubuntu's home moves to the root disk's own path (a rename: open files and working directories
  # follow it), then the layout comes up under a stopped CI Postgres.
  sudo systemctl stop postgresql@16-ownci
  sudo mkdir -p /var/lib/ownci && sudo mv /home/ubuntu /var/lib/ownci/ubuntu-home
  sudo systemctl start ownci-nvme.service || { sudo mkdir -p /home/ubuntu; mountpoint -q /home/ubuntu || sudo mount --bind /var/lib/ownci/ubuntu-home /home/ubuntu; exit 1; }
  sudo systemctl start postgresql@16-ownci
elif mountpoint -q /srv/ownci/mirror.git; then
  # The seeds on the root disk, seen through a bind of / (no submounts), take what setup just wrote to the NVMe copies.
  sudo mkdir -p /run/ownci-root && { mountpoint -q /run/ownci-root || sudo mount --bind / /run/ownci-root; }
  sudo rsync -a --delete /srv/ownci/mirror.git/ /run/ownci-root/srv/ownci/mirror.git/
  sudo systemctl stop postgresql@16-ownci
  sudo rsync -a --delete /var/lib/postgresql/16/ownci/ /run/ownci-root/var/lib/postgresql/16/ownci/
  sudo systemctl start postgresql@16-ownci
  sudo umount /run/ownci-root
fi

# The daemon updates its own cast binary, and the CLI reads a root-owned one as an MDM install it never updates
# (isManagedInstall): codecast-ci-od-1's was root's, so it stayed on the version it was imaged with, fell below the
# floor and stalled the pool (2026-12-15). The root half of a CI run updated it (ciRun/command.ts innerUnit). Here, so every host and the next image
# are repaired; only a binary under ubuntu's home is ubuntu's (a checkout's wrapper in /usr/local/bin stays root's).
cast_bin=$(readlink -f /home/ubuntu/.local/bin/cast 2>/dev/null || true)
case "$cast_bin" in
  /home/ubuntu/*) [ ! -e "$cast_bin" ] || [ "$(stat -c %U "$cast_bin")" = ubuntu ] || { sudo chown ubuntu:ubuntu "$cast_bin"; echo "cast binary $cast_bin given back to ubuntu"; } ;;
esac

echo "git $(/opt/ownci/git/bin/git version | cut -d' ' -f3); bun $(/opt/ownci/bun/$BUN_VERSION/bin/bun --version); node $(/opt/ownci/node/22/bin/node --version); userns $(sysctl -n kernel.apparmor_restrict_unprivileged_userns); sudo -n $(sudo -n true && echo ok); slots $SLOTS; pg $(sudo -u owncipg psql -h /run/ownci-pg -p 5440 -d postgres -Atc 'show server_version' 2>&1); vector $(awk -F"'" '/default_version/{print $2}' /usr/share/postgresql/16/extension/vector.control); netns $(ip netns list | grep -c ownci-s); slice $(systemctl show -p MemoryMax --value ownci.slice) cpuweight $(systemctl show -p CPUWeight --value ownci.slice); mirror $(git -C /srv/ownci/mirror.git rev-parse --short main); nvme $(findmnt -no SOURCE /home | grep -q nvme && findmnt -no SIZE /mnt/ownci || echo none)"
EOF
  } | on "$n"
}

# What people see a pool host called: "Codecast CI 4" for codecast-ci-4, else the first number no machine has (an
# on-demand host's "od-2" is its market, not a number of its own). Reads `cast devices --json`; prints nothing for a
# device that already has a name, so registering again never renames it.
shown_name() {
  jq -r --arg dev "$1" --arg host "$2" '(if type=="array" then . else .devices end) as $all
    | if any($all[]; .device_id==$dev and (.display_name // "")!="") then empty else
        [$all[] | .display_name // empty | ascii_downcase] as $taken
        | [($host | capture("-ci-(?<n>[0-9]+)$").n | tonumber), range(1; 1000)]
        | map("Codecast CI \(.)") | map(select(ascii_downcase | IN($taken[]) | not)) | first end'
}

register() {
  local n=$1 id; id=$(field_of "$n" id)
  [ -n "$id" ] || { echo "no pool host $n" >&2; exit 1; }
  cast hosts add "$id" --region "$REGION" --key "$KEY" --user ubuntu
  cast hosts logins "$id" --off "$(cast hosts logins --help | sed -n 's/^Logins: //p' | tr -d ' ')"
  # A clone of a pool image can find the agent-config mirror held by its source device ("other_device"); a CI host
  # needs the daemon, not that mirror, so the rest of registration goes on.
  cast hosts provision "$id" --idle 0 || echo "provision reported a failure (above); continuing: a CI host needs the daemon only" >&2
  # Provisioning installs sshfs (an agent host reaches a laptop's folders). A CI host never does, and GitHub's image
  # has none: cli tests that expect its absence would fail here alone.
  ssh "${ssh_opts[@]}" "ubuntu@$(ip_of "$n")" 'sudo DEBIAN_FRONTEND=noninteractive apt-get purge -y -qq sshfs >/dev/null'
  # The "ci:" purpose keeps every automatic placement off it and every credential push and account-pool draw away
  # from it (isCiReservation), so the clean below stays clean.
  local dev; dev=$(jq -r --arg id "$id" '(if type=="array" then . else .hosts end)[] | select(.id==$id) | .deviceId // empty' "$HOME/.codecast/browser/hosts.json")
  if [ -n "$dev" ]; then cast devices reserve "$dev" "ci: $REPO pool"; else echo "no device id for $id yet: reserve it with cast devices reserve <device> \"ci: $REPO pool\"" >&2; fi
  # Once the registry entry goes (below), nothing reports the instance's AWS name, and the app would call it "Cloud Linux".
  local shown; shown=$([ -z "$dev" ] || cast devices --json | shown_name "$dev" "$n" || true)
  [ -z "$shown" ] || cast devices rename "$dev" "$shown" || echo "could not name $n: cast devices rename $dev \"$shown\"" >&2
  clean "$n"
  # Left in this machine's host registry, the pool host is one `cast run` and `cast check --elsewhere` pick on their
  # own, and the pool stops it when idle, so every check here waits on it (ci-4, Dec 19). The instance is untouched.
  cast hosts rm "$id" --force
}

image() {
  local n=$1 id ami; id=$(field_of "$n" id)
  # The snapshot must not carry a login: wipe the source first (its git key stays; it is still that host's). The daemon
  # is stopped across the wipe and the snapshot, or it syncs the account pool back before the snapshot is taken.
  ssh "${ssh_opts[@]}" "ubuntu@$(ip_of "$n")" 'sudo systemctl stop codecast-daemon 2>/dev/null || true'
  clean "$n"
  ami=$(ec2 create-image --instance-id "$id" --no-reboot --name "codecast-ci-pool-$(date -u +%Y%m%d-%H%M)" --description "codecast CI pool host image from $n" \
    --tag-specifications 'ResourceType=image,Tags=[{Key=codecast-role,Value=ci-pool}]' 'ResourceType=snapshot,Tags=[{Key=codecast-role,Value=ci-pool}]' | jq -r .ImageId)
  echo "capturing $ami from $n"
  ssh "${ssh_opts[@]}" "ubuntu@$(ip_of "$n")" 'sudo systemctl start codecast-daemon 2>/dev/null || true'
  aws ec2 wait image-available --region "$REGION" --image-ids "$ami"
  # A clone of a codecast host makes itself its own machine at first boot (hosts/image.ts cloneResetUserData): new
  # machine id, no daemon identity, no credentials of the source. `register` then makes it a device of its own.
  # On top of that, a pool clone wipes every credential path again and drops the source's git device key, so the daemon
  # makes the clone a key of its own (cloud/hostGit.ts) before it reaches GitHub with anything.
  local ud; ud=$(cd "$(git rev-parse --show-toplevel)/packages/cli" && CLEAN="$(wipe_script /home/ubuntu key)" bun -e '
    import { cloneResetUserData } from "./src/hosts/image.ts";
    const extra = `  - [cloud-init-per, instance, codecast-ci-clean, sh, -c, ${JSON.stringify(process.env.CLEAN)}]\n`;
    process.stdout.write(Buffer.from(cloneResetUserData("ubuntu") + extra).toString("base64"))')
  local v; v=$(ec2 create-launch-template-version --launch-template-name "$TEMPLATE" --source-version '$Latest' --version-description "$ami from $n" \
    --launch-template-data "{\"ImageId\":\"$ami\",\"UserData\":\"$ud\"}" | jq -r .LaunchTemplateVersion.VersionNumber)
  ec2 modify-launch-template --launch-template-name "$TEMPLATE" --default-version "$v" >/dev/null
  echo "$TEMPLATE default is now version $v ($ami)"
}

# Seconds from the instance's last start (EC2 resets LaunchTime on every start) until ssh answers, the namespace
# and the CI Postgres are up, and the codecast daemon is running.
ready() {
  local n=$1 t0
  t0=$(date -j -u -f '%Y-%m-%dT%H:%M:%S' "$(field_of "$n" launched | cut -c1-19)" +%s 2>/dev/null || date -u -d "$(field_of "$n" launched)" +%s)
  until ssh "${ssh_opts[@]}" -o ConnectTimeout=3 "ubuntu@$(ip_of "$n")" \
    'systemctl is-active -q ownci-netns@0 postgresql@16-ownci && pgrep -u ubuntu -f "codecast|cast.*daemon" >/dev/null' 2>/dev/null; do sleep 2; done
  echo "$n ready $(( $(date +%s) - t0 ))s after its start"
}

case "${1:-}" in
  ls) pool_json | jq -r '.[] | [.name, .id, .market, .type, .zone, .state, .ip] | @tsv' ;;
  launch) shift; launch "$@" ;;
  setup) if [ "${2:-}" = all ]; then for n in $(pool_json | jq -r '.[] | select(.state=="running") | .name'); do setup_one "$n"; done; else setup_one "${2:?name}"; fi ;;
  register) register "${2:?name}" ;;
  clean) clean "${2:?name}" ;;
  image) image "${2:?name}" ;;
  ready) ready "${2:?name}" ;;
  *) sed -n '2,19p' "$0"; exit 2 ;;
esac
