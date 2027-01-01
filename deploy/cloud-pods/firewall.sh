#!/bin/sh
# Keeps the Cloud Pods on this host away from its private network. Run it as root, before the agent starts and after each
# change here; it takes effect at once and before Docker at every boot.
#
# A pod's traffic leaves with the host's address, so whatever trusts the host would trust every pod. Above all that is EFS,
# which would show each pod the files of all of them. Only name servers stay open, and a pod's own network, which Docker
# keeps apart from the others.
set -eu
umask 022

command -v nft >/dev/null || { apt-get update && apt-get install -y nftables; }

# 10.231.0.0/16 is where packages/hub/src/cloud-agent/server.ts makes the pods' networks.
cat > /etc/helm-pods.nft <<'RULES'
table inet helm_pods
delete table inet helm_pods
table inet helm_pods {
  chain forward {
    type filter hook forward priority filter - 10; policy accept;
    ip saddr != 10.231.0.0/16 accept
    ip daddr 10.231.0.0/16 accept
    meta l4proto { tcp, udp } th dport 53 accept
    ip daddr { 10.0.0.0/8, 100.64.0.0/10, 169.254.0.0/16, 172.16.0.0/12, 192.168.0.0/16 } reject with icmp admin-prohibited
  }
}
RULES

cat > /etc/systemd/system/helm-pods-firewall.service <<'UNIT'
[Unit]
Description=Keep Helm Cloud Pods away from the private network
Before=docker.service

[Service]
Type=oneshot
ExecStart=/usr/sbin/nft -f /etc/helm-pods.nft

[Install]
RequiredBy=docker.service
UNIT

# Not started through systemd, which would restart Docker and with it every pod.
nft -f /etc/helm-pods.nft
systemctl daemon-reload
systemctl enable helm-pods-firewall.service
