#!/usr/bin/env bash
# Makes an Ubuntu LTS machine, ARM or x86_64, rented or in an office, a host for Cloud Pods, and updates one that is.
# Run it as root from a copy of the repository. The machine should be for this alone. It keeps its settings in /etc/helm-cloud.env.
#
#   sudo deploy/cloud-pods/setup-host.sh --region office [--hub 100.101.102.103:443] [--disk /dev/nvme1n1]
#
#   --region NAME      What the Hub calls this place: an AWS region, or any name of letters, digits and hyphens.
#   --disk DEVICE      An empty disk, partition or LVM volume for everything that is the pods'. Without it, a file takes four
#                      fifths of what is free on the system's disk now. Only the first time. One that this script made for
#                      another machine is taken with the people's files on it.
#   --hub IP:PORT      Where pods find the Hub, if that is a private address (office, Tailscale) or this machine: they can
#                      reach no other private address. "none" takes it back.
#   --dns "IP IP"      DNS servers for pods, 1.1.1.1 and 9.9.9.9 by default. For a network that only lets its own through.
#   --workspaces DIR   Where the pods' /workspace folders are, on the pods' disk by default. Mount a network disk first.
#   --domain NAME      Have Caddy answer https://NAME for the Hub. Not needed over Tailscale.
#   --version X        The version the pods say they are. By default what git says, and without git the one that is in use.
set -euo pipefail
umask 022

cd "$(dirname "${BASH_SOURCE[0]}")/../.."
SETTINGS=/etc/helm-cloud.env
ROOT=/srv/helm       # XFS, which can hold each person to a limit.
PODS=10.231.0.0/16   # All the pods' networks (packages/hub/src/cloud-agent/server.ts).
SLICE=helmpods.slice # All the pods' containers (the same file).

fail() { echo "ERROR: $*" >&2; exit 1; }
step() { echo "==> $*"; }
# People write in it too, so it is read as systemd reads it: with quotes or without, and the last of two lines counts.
saved() {
  [[ -f $SETTINGS ]] || return 0
  local line key val found="" has=0
  while IFS= read -r line || [[ -n $line ]]; do
    line="${line%$'\r'}"
    line="${line#"${line%%[![:space:]]*}"}"
    [[ -z $line || $line == \#* || $line == \;* || $line != *=* ]] && continue
    key="${line%%=*}"
    key="${key%"${key##*[![:space:]]}"}"
    [[ $key == "$1" ]] || continue
    val="${line#*=}"
    val="${val#"${val%%[![:space:]]*}"}"
    val="${val%"${val##*[![:space:]]}"}"
    if [[ $val == \"*\" && ${#val} -ge 2 ]]; then
      val="${val:1:${#val}-2}"
      val="${val//\\\"/\"}"
      val="${val//\\\\/\\}"
    elif [[ $val == \'*\' && ${#val} -ge 2 ]]; then
      val="${val:1:${#val}-2}"
    fi
    found="$val"
    has=1
  done < "$SETTINGS"
  (( has )) && printf '%s\n' "$found"
  return 0
}
save() {
  local esc="${2//\\/\\\\}" tmp line trimmed key
  esc="${esc//\"/\\\"}"
  tmp=$(mktemp "${SETTINGS}.XXXXXX")
  if [[ -f $SETTINGS ]]; then
    chmod --reference="$SETTINGS" "$tmp" 2>/dev/null || chmod 644 "$tmp"
    while IFS= read -r line || [[ -n $line ]]; do
      trimmed="${line%$'\r'}"
      trimmed="${trimmed#"${trimmed%%[![:space:]]*}"}"
      if [[ $trimmed == *=* && $trimmed != \#* && $trimmed != \;* ]]; then
        key="${trimmed%%=*}"
        key="${key%"${key##*[![:space:]]}"}"
        [[ $key == "$1" ]] && continue
      fi
      printf '%s\n' "${line%$'\r'}"
    done < "$SETTINGS" > "$tmp"
  else
    chmod 644 "$tmp"
  fi
  printf '%s="%s"\n' "$1" "$esc" >> "$tmp"
  mv "$tmp" "$SETTINGS"
}

REGION=$(saved HELM_CLOUD_REGION)
HUB=$(saved HELM_CLOUD_HUB)
DNS=$(saved HELM_CLOUD_POD_DNS)
WORKSPACES=$(saved HELM_CLOUD_WORKSPACES_ROOT)
DISK=""
DOMAIN=""
VERSION=""
while [[ $# -gt 0 ]]; do
  case "$1" in
    -h|--help) sed -n '2,16p' deploy/cloud-pods/setup-host.sh; exit 0 ;;
    --region) REGION="${2:?}" ;;
    --disk) DISK="${2:?}" ;;
    --hub) HUB="${2:?}" ;;
    --dns) DNS="${2:?}" ;;
    --workspaces) WORKSPACES="${2:?}" ;;
    --domain) DOMAIN="${2:?}" ;;
    --version) VERSION="${2:?}" ;;
    *) fail "Unknown option: $1" ;;
  esac
  shift 2
done
[[ $HUB == none ]] && HUB=""
DNS="${DNS:-1.1.1.1 9.9.9.9}"
WORKSPACES="${WORKSPACES:-$ROOT/workspaces}"

[[ $EUID -eq 0 ]] || fail "Run this as root, with sudo."
SYSTEM=$(. /etc/os-release && echo "$PRETTY_NAME")
[[ $SYSTEM == Ubuntu*LTS* ]] || fail "This needs an LTS version of Ubuntu, not $SYSTEM."
[[ $REGION =~ ^[A-Za-z0-9-]{2,64}$ ]] || fail "Say what the Hub calls this place, for example --region office."
IP='([0-9]{1,3}\.){3}[0-9]{1,3}'
[[ -z $HUB || $HUB =~ ^$IP:[0-9]+$ ]] || fail "--hub is an IPv4 address and a port, for example 100.101.102.103:443."
[[ $DNS =~ ^$IP(\ $IP)*$ ]] || fail "--dns is one or more IPv4 addresses, for example \"1.1.1.1 9.9.9.9\"."
WORKSPACES="${WORKSPACES%/}"
[[ $WORKSPACES =~ ^/[A-Za-z0-9/_.-]+$ && ! $WORKSPACES =~ (^|/)\.\.?(/|$) && $WORKSPACES != "$ROOT" && $WORKSPACES != "$ROOT/pods" ]] || fail "--workspaces is a full path, and not $ROOT or $ROOT/pods."
[[ -z $DOMAIN || $DOMAIN =~ ^[A-Za-z0-9.-]+$ ]] || fail "--domain is a name, for example office.example.com."
# In the wrong place the pods would all start with an empty folder, or fill the system's disk, which has no limit per person.
check_workspaces() {
  local p="$WORKSPACES" there="$WORKSPACES"
  while [[ $p != / && $p != "$ROOT" ]]; do
    if findmnt --fstab "$p" >/dev/null && ! mountpoint -q "$p"; then fail "$p is not mounted."; fi
    p=$(dirname "$p")
  done
  if [[ $WORKSPACES/ != "$ROOT"/* ]]; then
    while [[ ! -e $there ]]; do there=$(dirname "$there"); done
    [[ $(findmnt -no TARGET --target "$there") != / ]] || fail "$WORKSPACES is on the system's disk. Mount the disk for --workspaces first."
  fi
}
check_workspaces
VERSION="${VERSION:-$(git -c safe.directory='*' describe --tags 2>/dev/null || saved HELM_CLOUD_VERSION)}"
[[ -n $VERSION ]] || fail "Say which version of Helm this is, for example --version 0.2.18."

step "Installing what this needs"
export DEBIAN_FRONTEND=noninteractive
# Ubuntu may be busy with its own updates. apt-get can wait for that only when it installs.
update_lists() {
  for _ in {1..24}; do if apt-get update -q; then return; fi; sleep 5; done
  fail "apt-get update does not work, see above."
}
update_lists
# Without fuse-overlayfs: where that is, Podman uses it for good after one start of the machine with a full disk. The folders of all
# containers would then end with the agent, whenever that restarts.
apt-get install -qy -o DPkg::Lock::Timeout=300 ca-certificates catatonit curl fuse-overlayfs- nftables podman runc unattended-upgrades xfsprogs
# Ubuntu's own would start every container with the machine, also one that was stopped, and use Podman before the agent has made sure
# that there is room for it. The agent does all that is needed, and needs no socket.
for unit in podman.socket podman.service podman-restart.service podman-auto-update.timer podman-auto-update.service podman-clean-transient.service; do
  # Ubuntu 24.04 and 26.04 have them all.
  if systemctl cat "$unit" >/dev/null 2>&1; then systemctl disable -q --now "$unit"; fi
done

# This one throws away everybody's rules when it starts or stops, so also those that keep pods away from this machine.
if systemctl is-enabled -q nftables.service 2>/dev/null; then fail "Turn off nftables.service and have your own rules in ufw: it would remove the pods' firewall."; fi
systemctl mask -q nftables.service

step "The pods' disk, $ROOT"
mkdir -p "$ROOT"
if ! findmnt --fstab "$ROOT" >/dev/null; then
  # Each step can be cut off, and the next run goes on from there.
  if [[ -n $DISK ]]; then
    # It refuses one that has something on it. One with this name was made here before, or for another machine.
    [[ $(blkid -s LABEL -o value "$DISK") == helm-pods ]] || mkfs.xfs -q -L helm-pods "$DISK"
    WHAT="UUID=$(blkid -s UUID -o value "$DISK")" OPTIONS=pquota,noatime,nofail
  else
    WHAT=/srv/helm.xfs OPTIONS=loop,pquota,noatime,nofail
    # All of it is taken now, so that the system's disk can't be full for it later.
    if [[ ! -e $WHAT ]]; then
      rm -f "$WHAT.new"
      fallocate -l $(($(df --output=avail -B1M /srv | tail -1) * 4 / 5))M "$WHAT.new"
      mkfs.xfs -q "$WHAT.new"
      mv "$WHAT.new" "$WHAT"
    fi
  fi
  mountpoint -q "$ROOT" || mount -o "$OPTIONS" "$WHAT" "$ROOT"
  echo "$WHAT $ROOT xfs $OPTIONS 0 0" >> /etc/fstab
  systemctl daemon-reload
elif [[ -n $DISK ]]; then
  fail "The pods already have a disk, see /etc/fstab. Leave --disk out."
fi
mountpoint -q "$ROOT" || mount "$ROOT"
findmnt -no FSTYPE,OPTIONS "$ROOT" | grep -q '^xfs.*prjquota' || fail "$ROOT has to be XFS, mounted with pquota: nothing else limits what one person puts there."
mkdir -p "$ROOT/pods" "$WORKSPACES" /var/lib/helm-cloud-agent
chmod 700 "$ROOT/pods" "$WORKSPACES" /var/lib/helm-cloud-agent

step "Keeping pods away from this machine and its private networks"
# Rules of our own, before Podman's and next to ufw's. Podman keeps the pods' networks from each other too, until somebody clears its rules.
# The Hub is told by the address the pod asked for: for a container on this machine Podman has put in another by then.
TO_HUB=${HUB:+"meta l4proto tcp ct original ip daddr ${HUB%:*} ct original proto-dst ${HUB#*:} accept"}
cat > /etc/helm-pods.nft <<NFT
# Written by Helm's setup-host.sh.
table inet helm_pods
delete table inet helm_pods
table inet helm_pods {
  # All that comes out of a container, before anything else looks at it. Containers are on bridges, whatever those are called.
  chain early {
    type filter hook prerouting priority raw - 5; policy accept;
    # IPv6: the rules below are about IPv4, and what pods need has that too.
    meta iifkind "bridge" meta nfproto ipv6 drop
    # The address of somebody else.
    meta iifkind "bridge" fib saddr . iif oif missing drop
  }
  chain may {
    ct state established,related accept
    ip daddr { ${DNS// /, } } meta l4proto { tcp, udp } th dport 53 accept
    $TO_HUB
  }
  # To this machine.
  chain input {
    type filter hook input priority filter - 5; policy accept;
    ip saddr $PODS jump may
    ip saddr $PODS reject with icmpx admin-prohibited
  }
  # Through it.
  chain forward {
    type filter hook forward priority filter - 5; policy accept;
    ip saddr $PODS jump may
    # Its own network, which is the one it came in from.
    ip saddr $PODS ip daddr $PODS fib daddr . iif oif exists accept
    ip saddr $PODS ip daddr {
      0.0.0.0/8, 10.0.0.0/8, 100.64.0.0/10, 127.0.0.0/8, 169.254.0.0/16, 172.16.0.0/12,
      192.0.0.0/24, 192.168.0.0/16, 198.18.0.0/15, 224.0.0.0/3
    } reject with icmpx admin-prohibited
  }
}
NFT
# The agent requires it, and only the agent starts pods: no rules, no pods.
cat > /etc/systemd/system/helm-pods-firewall.service <<'UNIT'
[Unit]
Description=Keeps Helm's Cloud Pods away from this machine and its private networks
After=ufw.service

[Service]
Type=oneshot
RemainAfterExit=yes
ExecStart=/usr/sbin/nft -f /etc/helm-pods.nft
UNIT
# What all pods share whatever their limits are, so that one can't use it up for the others. Their own memory limits what they make of it.
cat > /etc/sysctl.d/60-helm-pods.conf <<'SYSCTL'
fs.inotify.max_user_instances = 1048576
fs.inotify.max_user_watches = 16777216
fs.aio-max-nr = 16777216
# Memory areas of one process. Databases such as Elasticsearch don't start below 262144.
vm.max_map_count = 1048576
# The pods' ports on this machine.
net.ipv4.ip_local_reserved_ports = 45000-46999
SYSCTL
sysctl -q -p /etc/sysctl.d/60-helm-pods.conf
systemctl daemon-reload
nft -f /etc/helm-pods.nft
systemctl restart helm-pods-firewall.service

# ufw refuses what it has no rule for, so the pods would have no internet. What they may not reach is refused above all the same. These also
# count when somebody turns ufw on later. The second network is the one that Podman builds images in.
if command -v ufw >/dev/null; then
  for network in "$PODS" 10.88.0.0/16; do ufw route allow from "$network" comment "Helm Cloud Pods" >/dev/null; done
  # Not for an address where the Hub was before.
  ufw show added | sed -n "s/^ufw \(allow from .*\) comment 'Helm Cloud Pods'\$/\1/p" | while read -r rule; do ufw delete $rule </dev/null >/dev/null; done
  if [[ -n $HUB ]]; then ufw allow proto tcp from "$PODS" to "${HUB%:*}" port "${HUB#*:}" comment "Helm Cloud Pods" >/dev/null; fi
fi

step "Podman"
mkdir -p /etc/containers/containers.conf.d /etc/containers/registries.conf.d
cat > /etc/containers/storage.conf <<CONF
# Written by Helm's setup-host.sh. On the disk that limits what each container writes.
[storage]
driver = "overlay"
graphroot = "$ROOT/containers"
runroot = "/run/containers/storage"
CONF
cat > /etc/containers/containers.conf.d/helm-pods.conf <<'CONF'
# Written by Helm's setup-host.sh. runc gets Ubuntu's security updates without Ubuntu Pro, and no log grows without end.
[containers]
log_driver = "k8s-file"
log_size_max = 20000000
[engine]
runtime = "runc"
CONF
echo 'unqualified-search-registries = ["docker.io"]' > /etc/containers/registries.conf.d/helm-pods.conf

if [[ -n $DOMAIN ]]; then
  step "Caddy for https://$DOMAIN"
  if ! command -v caddy >/dev/null; then
    mkdir -p /etc/apt/keyrings
    curl -fsSL https://dl.cloudsmith.io/public/caddy/stable/gpg.key -o /etc/apt/keyrings/caddy.asc
    echo "deb [signed-by=/etc/apt/keyrings/caddy.asc] https://dl.cloudsmith.io/public/caddy/stable/deb/debian any-version main" > /etc/apt/sources.list.d/caddy-stable.list
    update_lists
    apt-get install -qy -o DPkg::Lock::Timeout=300 caddy
  fi
  # The whole name, and not in a comment.
  if ! grep -qE "^([^#]*[^#[:alnum:].-])?${DOMAIN//./\\.}([^[:alnum:].-]|\$)" /etc/caddy/Caddyfile; then
    printf '\n%s {\n\treverse_proxy 127.0.0.1:4444 {\n\t\tflush_interval -1\n\t}\n}\n' "$DOMAIN" >> /etc/caddy/Caddyfile
    systemctl reload-or-restart caddy
  fi
fi

# Ubuntu's own security updates come by themselves, those of Caddy only with this.
cat > /etc/apt/apt.conf.d/52helm-pods <<'APT'
APT::Periodic::Update-Package-Lists "1";
APT::Periodic::Unattended-Upgrade "1";
Unattended-Upgrade::Origins-Pattern { "origin=cloudsmith/caddy/stable"; };
APT

step "Building and starting Helm $VERSION"
save HELM_CLOUD_REGION "$REGION"
save HELM_CLOUD_HUB "$HUB"
save HELM_CLOUD_POD_DNS "$DNS"
save HELM_CLOUD_WORKSPACES_ROOT "$WORKSPACES"
# Anew each time, so with today's security updates, and no half-built images stay. Among the pods, so that it can't take the machine's memory.
build() { podman build --pull=newer --layers=false --cgroup-parent "$SLICE:helm:build$$" --ignorefile "$1.dockerignore" -f "$1" "${@:2}" .; }
build deploy/cloud-pods/Dockerfile.pod -t helm-cloud-pod:latest --build-arg "HELM_BUILD_VERSION=$VERSION"
BUILT=$(mktemp -d)
build deploy/cloud-pods/Dockerfile.agent --output "type=local,dest=$BUILT"
install -m 755 "$BUILT/helm-cloud-agent" /usr/local/bin/
rm -r "$BUILT"
cat > /etc/systemd/system/helm-cloud-agent.service <<UNIT
[Unit]
Description=Helm's Cloud Pods: their containers, and the Hub's way to them
Requires=helm-pods-firewall.service
After=helm-pods-firewall.service network-online.target
Wants=network-online.target
# Without their disks the pods would start on empty folders.
RequiresMountsFor=$ROOT $WORKSPACES

[Service]
EnvironmentFile=$SETTINGS
ExecStart=/usr/local/bin/helm-cloud-agent
Restart=always
RestartSec=5
# Podman goes on with what it is doing when the agent ends: cut off in the middle, it leaves a pod that runs with no way to it, or a port
# that nothing can use. An agent that is told to stop waits for it, and after a crash the next one starts five seconds later.
KillMode=process
OOMScoreAdjust=-900

[Install]
WantedBy=multi-user.target
UNIT
systemctl daemon-reload
systemctl enable -q helm-cloud-agent.service
systemctl restart helm-cloud-agent.service
save HELM_CLOUD_VERSION "$VERSION"

step "Done. Running pods move to this version within five minutes, each when no agent is working in it."
echo "The Hub asks for this machine's token when you register it under Cloud Pods: sudo cat /var/lib/helm-cloud-agent/agent-token.txt"
if ! pro status 2>/dev/null | grep -q '^esm-apps .*enabled'; then
  echo "Podman's security updates come only with Ubuntu Pro: get a token on https://ubuntu.com/pro, then sudo pro attach <token>"
fi
if [[ -e /run/reboot-required ]]; then echo "Ubuntu wants a restart, for a new kernel for example."; fi
