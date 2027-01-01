# Helm Multi-Region AWS Cloud Pods (EFS One Zone + S3)

Always-on `helmd` for each person, in a container on AWS EC2 (`m7g.2xlarge`, 8 vCPU / 32 GB RAM), backed by **EFS One Zone** (full POSIX `/workspace`, elastic pay-per-GB with 14-day Infrequent Access) and **S3** (20 GB/user synced blob store on Helm Hub).

## What runs

The Cloud Pod Agent (`packages/hub/src/cloud-agent`) makes two containers for each person, on a network only those two share:

| Container | What it is | How it runs |
| --- | --- | --- |
| `helm-pod-<user>` | `Dockerfile.pod`: helmd, Claude Code, Codex and Chromium | As user 1000 without new privileges, published on `127.0.0.1` only. `seccomp.json` is Docker's default profile plus the user namespaces Chromium's sandbox needs. Nothing gets in without a token, not even from inside. |
| `helm-pod-<user>-browser` | [Blood Browser](https://github.com/context-dot-dev/blood-browser), pinned by digest in `server.ts`, for signed-out public pages | As nobody, read-only, no capabilities, folders, secrets or published port, 1 GB of memory. It wants a token and refuses private addresses. |

- **Browsers.** helmd finds Blood Browser through `HELM_PUBLIC_BROWSER_URL` (its CDP address) and `HELM_PUBLIC_BROWSER_TOKEN`. When it can't show a page (`packages/daemon/src/browser/public-page.ts` has the rule), the page opens in Chromium instead and the agent is told why. Blood Browser's encryption is unaudited, so agents are told never to type secrets there, and helmd refuses to type into its password fields. Chromium runs beside helmd, as the same user, and closes after 10 minutes without use. Only its own sandbox is between a hostile page in it and what is in `/data`, including the vault.
- **Coding CLIs.** When the Hub has a Claude or Codex provider, helmd points the CLI at it when it starts, with the pod's own Hub key. Otherwise the CLI uses its own login.
- **Updates.** The agent replaces a container whose image or settings changed: when it starts, every five minutes, and when its owner uses or ensures the pod, each time only if nothing is at work in it: no agent, App Builder edit, app action or automation. Restart does it at once, also for a pod that hangs. So does a new Hub key, which the pod gets whenever its owner signs out a device: whoever had that device may have something running in it. The files stay. A new version of Blood Browser is downloaded first, within the same five minutes.
- **Stopped pods** start again when somebody uses them.
- **Synced folder.** `/workspace` is the owner's Cloud folder. helmd keeps its mark (`.helm-cloud-folder`) in it and its record of the last sync in `/data`. When the network disk isn't mounted, the pod gets an empty folder without the mark: it stops syncing, and nothing is deleted anywhere. Mount the disk and restart the pod; don't set the folder up again in Helm's settings.

## Storage Split

- **Fast local EBS (`/srv/helm-pods/<userId>/data` → `/data`):** SQLite WAL (`helm.db`), secrets, Chromium profile, and the home folder (`/data/home`) with the CLIs' logins and sessions.
- **Elastic EFS One Zone (`/mnt/helm-efs/<userId>/workspace` → `/workspace`):** Full POSIX workspace, where agents start when their chat has no other folder. No 800 GB pre-allocated EBS needed, and 14-day Infrequent Access auto-tiers cold files to `$0.013/GB/mo`.
- **S3 (`HELM_HUB_S3_BUCKET`):** Global content-addressed blob store on Helm Hub (default **20 GB per user**, editable in Hub Dashboard) keeping laptops (`~/Helm/Cloud`), Cloud Pods (`/workspace`), and Mobile in sync with fleet-wide live transfer status.

## Provision `us-east-1` (EC2 + EFS One Zone + S3)

```bash
./deploy/cloud-pods/provision-aws.sh \
  --region us-east-1 \
  --domain us-east-1.pods.noscrubs.dev \
  --hub-ip 34.232.38.131
```

It prints the command that builds the images and starts the agent; run that again to update. Then configure `HELM_HUB_S3_BUCKET` on `helm.noscrubs.dev` and register the host in **Helm Hub → Cloud Pods** (`https://helm.noscrubs.dev/dashboard#cloud`).

Update the Hub and the agent together. A pod from before they knew each other's settings is set up again, on its old files, the next time its owner uses it. Those pods also had files inside the container: what agents made in chats without a folder is in `/app`, and the CLIs' logins and sessions are in `/root`. The new pod doesn't have these, so the old container is not removed but stopped and kept as `helm-pod-<user>-old`. Don't start it: it would use the same `/data` as the new one. On the host:

```bash
docker diff helm-pod-<user>-old | grep -E '^[AC] /(app|root)'   # what was added or changed in it
docker cp helm-pod-<user>-old:/app/<folder> /mnt/helm-efs/<user>/workspace/
chown -R 1000:1000 /mnt/helm-efs/<user>/workspace/<folder>
docker rm helm-pod-<user>-old                                   # when nothing in it is needed any more
```

When the Hub deletes an account, the agent removes both containers, the old one and the person's folders.

## Test

`.github/workflows/cloud-pods.yml` runs `smoke.ts` on changes to these files, or by hand: it builds the images, starts Hub and agent with docker compose, has them make a pod, and checks the CLIs, both browsers, the synced folder, and that everything survives a restart, a stop and a new image.
