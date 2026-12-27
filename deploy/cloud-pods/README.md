# Helm Multi-Region AWS Cloud Pods (EFS One Zone + S3)

Run always-on per-user `helmd` containers (with pre-wired coding CLIs + lazy Playwright Chromium that auto-shuts down after 10 minutes of idle) on AWS EC2 (`m7g.2xlarge`, 8 vCPU / 32 GB RAM) backed by **EFS One Zone** (full POSIX `/workspace`, elastic pay-per-GB with 14-day Infrequent Access) and **S3** (20 GB/user synced blob store on Helm Hub).

## Storage Split

- **Fast local EBS (`/srv/helm-pods/<userId>/data`):** SQLite WAL (`helm.db`), secrets, and Chromium profile.
- **Elastic EFS One Zone (`/mnt/helm-efs/<userId>/workspace` → `/workspace`):** Full POSIX workspace for Python, `git`, Claude Code, Codex, and reports — no 800 GB pre-allocated EBS needed, and 14-day Infrequent Access auto-tiers cold files to `$0.013/GB/mo`.
- **S3 (`HELM_HUB_S3_BUCKET`):** Global content-addressed blob store on Helm Hub (default **20 GB per user**, editable in Hub Dashboard) keeping laptops (`~/Helm/Cloud`), Cloud Pods (`/workspace`), and Mobile in sync with fleet-wide live transfer status.

## Provision `us-east-1` (EC2 + EFS One Zone + S3)

```bash
chmod +x deploy/cloud-pods/provision-aws.sh
./deploy/cloud-pods/provision-aws.sh \
  --region us-east-1 \
  --domain us-east-1.pods.noscrubs.dev \
  --hub-ip 34.232.38.131
```

Then configure `HELM_HUB_S3_BUCKET` on `helm.noscrubs.dev` and register the host in **Helm Hub → Cloud Pods** (`https://helm.noscrubs.dev/dashboard#cloud`).
