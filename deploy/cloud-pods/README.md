# Helm Multi-Region AWS Cloud Pods

Run always-on per-user `helmd` containers (with pre-wired coding CLIs + lazy Playwright Chromium that auto-shuts down after 10 minutes of idle) on regional AWS EC2 hosts (`m7g.2xlarge`, 8 vCPU / 32 GB RAM, 200 GB encrypted gp3 EBS).

## Architecture

1. **Helm Hub (`https://helm.noscrubs.dev`)**:
   - Relays OpLog, AES-256-GCM encrypted secrets, chat attachments, and `~/Helm/Cloud` workspace files across every user's laptop, Cloud Pod, and phone.
   - Picks the **nearest enabled regional EC2 host** (from user preference, IANA timezone, or Cloudflare country header) when provisioning a user's Cloud Pod.
   - Reverse-proxies HTTP, SSE, and WebSockets at `https://helm.noscrubs.dev/pods/me/*` using the user's normal Hub API key — zero Tailscale setup needed.

2. **Regional AWS EC2 Host (`helm-cloud-host-<region>`)**:
   - Runs `cloud-agent` bound to `127.0.0.1:4444` behind Caddy TLS (`:443`, firewall restricted to Hub IP).
   - Spawns isolated Docker containers (`helm-pod-<userId>`) bound to `127.0.0.1:45000+` with persistent EBS directories `/srv/helm-pods/<userId>/{data,workspace}`.
   - Auto-configures each container's `HELM_HUB_URL`, `HELM_HUB_API_KEY`, `HELM_MESH_TOKEN` (per-user sync key), and `/p/<slug>` provider URLs.

## Provision a New Region (e.g. Mumbai `ap-south-1` or Virginia `us-east-1`)

```bash
chmod +x deploy/cloud-pods/provision-aws.sh
./deploy/cloud-pods/provision-aws.sh \
  --region ap-south-1 \
  --domain ap-south-1.pods.noscrubs.dev \
  --hub-ip 34.232.38.131
```

Then register the new host in **Helm Hub → Cloud Pods** (`https://helm.noscrubs.dev/dashboard#cloud`). Adding more regions later automatically places new users in whichever region is closest to them.
