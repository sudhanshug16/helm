# Helm Multi-Region AWS Cloud Pods (EFS One Zone + S3)

Always-on `helmd` for each person, in a container on AWS EC2 (`m7g.2xlarge`, 8 vCPU / 32 GB RAM), backed by **EFS One Zone** (full POSIX `/workspace`, elastic pay-per-GB with 14-day Infrequent Access) and **S3** (20 GB/user synced blob store on Helm Hub).

## What runs

The Cloud Pod Agent (`packages/hub/src/cloud-agent`) makes two containers for each person, on a network only those two share:

| Container | What it is | How it runs |
| --- | --- | --- |
| `helm-pod-<user>` | `Dockerfile.pod`: helmd, Claude Code, Codex and Chromium | As user 1000 without new privileges, published on `127.0.0.1` only. `seccomp.json` is Docker's default profile plus the user namespaces Chromium's sandbox needs. Nothing gets in without a token, not even from inside. |
| `helm-pod-<user>-browser` | [Blood Browser](https://github.com/context-dot-dev/blood-browser), pinned by digest in `server.ts`, for signed-out public pages | As nobody, read-only, no capabilities, folders, secrets or published port, 1 GB of memory. It wants a token and refuses private addresses. |

- **Browsers.** helmd finds Blood Browser through `HELM_PUBLIC_BROWSER_URL` (its CDP address) and `HELM_PUBLIC_BROWSER_TOKEN`. When it can't show a page (`packages/daemon/src/browser/public-page.ts` has the rule), the page opens in Chromium instead and the agent is told why. Blood Browser's encryption is unaudited, so agents are told never to type secrets there, and helmd refuses to type into its password fields. Chromium runs beside helmd, as the same user, and closes after 10 minutes without use. When it no longer answers, helmd starts it again. Above 20 tabs in one browser the one that was not used for longest closes, but no pinned one. Only Chromium's own sandbox is between a hostile page in it and what is in `/data`, including the vault.
- **Firewall.** `firewall.sh` keeps every pod away from the host's private network, except name servers. The commands below run it. Without it a pod could read and change everybody's `/workspace`: its traffic has the host's address, and EFS trusts that. The rules are the host's, in place before Docker starts. If they can't be set at boot, Docker doesn't start either: `systemctl status helm-pods-firewall`. `sudo nft list table inet helm_pods` shows them.
- **Coding CLIs.** When the Hub has a Claude or Codex provider, helmd points the CLI at it when it starts, with the pod's own Hub key. Otherwise the CLI uses its own login.
- **Limits.** A pod gets `HELM_CLOUD_POD_MEMORY` and `HELM_CLOUD_POD_CPUS`, 4 GB and 2 by default, and 4096 processes. Linux counts threads there: helmd with Chromium and one page is about 170, each further tab about 14.
- **Tools.** The image has what nearly every job needs, and fonts for all scripts. What is large or seldom needed (Bun, compilers, Go, PostgreSQL, ffmpeg, pandoc) agents install in the home folder, which is on `/data` and comes first on their PATH. `packages/daemon/src/agents/cloud-pod.ts` is the note that tells them all this: it has to stay true for `Dockerfile.pod`, and `smoke.ts` tries its promises. The list of tools and the idea of such a note come from [t3os](https://github.com/pingdotgg/t3os).
- **Out of memory.** Linux kills what agents started before helmd, so a runaway build doesn't take the chats with it.
- **The machine's kernel.** `sysctl.conf` allows more file watchers and memory areas than Ubuntu, for dev servers and databases. A pod can't change these. The commands that set up and update a machine install it.
- **Updates.** The agent replaces a container whose image or settings changed: when it starts, every five minutes, and when its owner uses or ensures the pod, each time only if nothing is at work in it: no agent, App Builder edit, app action or automation, and no upload or other request on its way. A request in which nothing moved for two minutes counts as hung and is cut off. Restart does it at once, also for a pod that hangs. So does a new Hub key, which the pod gets whenever its owner signs out a device: whoever had that device may have something running in it. The files stay. Once no container uses the old image, the agent removes that too. A new version of Blood Browser is downloaded first, within the same five minutes.
- **Stopped pods** start again when somebody uses them.
- **Deleted accounts.** When the Hub deletes an account, the agent removes both containers, the old one and the person's folders.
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

It prints the command that builds the images and starts the agent. Then configure `HELM_HUB_S3_BUCKET` on `helm.noscrubs.dev` and register the host in **Helm Hub → Cloud Pods** (`https://helm.noscrubs.dev/dashboard#cloud`).

## Update

On your computer, in a checkout of Helm. The host has no git, so the version goes along:

```bash
git fetch --tags && git checkout <tag of the release>
VERSION=$(git describe --tags)
git archive HEAD -- package.json bun.lock tsconfig.base.json packages/protocol packages/core packages/daemon packages/hub apps/desktop/ardia-plugin/src/shared deploy/cloud-pods \
  | ssh ubuntu@<host> "rm -rf /opt/helm/packages /opt/helm/apps /opt/helm/deploy/cloud-pods && tar -xf - -C /opt/helm && cd /opt/helm \
      && sudo sh deploy/cloud-pods/firewall.sh \
      && sudo install -m 644 deploy/cloud-pods/sysctl.conf /etc/sysctl.d/90-helm-pods.conf && sudo sysctl -q --system \
      && docker build -t helm-cloud-pod:latest --build-arg HELM_BUILD_VERSION=$VERSION -f deploy/cloud-pods/Dockerfile.pod . \
      && HELM_CLOUD_REGION=us-east-1 docker compose -f deploy/cloud-pods/docker-compose.yml up -d --build"
```

Set the same `HELM_CLOUD_*` values as at the first start. The agent then moves each running pod as soon as nothing is at work in it, and a stopped one when its owner uses it. `docker exec helm-pod-<user> helmd --version` on the host says what a pod runs. Helm itself doesn't offer to update a Cloud Pod.

Docker keeps parts of each build, several GB, to be faster the next time. `docker builder prune` on the host removes them.

### A Cloud Pod of v0.2.18 or older

These ran as root and kept some files inside the container. Update the Hub and the agent together, once:

1. Let the agents in the pods finish. On the host, stop everything and copy what the pods have. There is no way back to the old release without this copy:

   ```bash
   docker stop $(docker ps -q --filter name=helm-cloud-host --filter name=helm-pod-)
   sudo cp -a /srv/helm-pods /srv/helm-pods.before    # chats, tasks, notes, secrets
   sudo cp -a /mnt/helm-efs /mnt/helm-efs.before      # the files in /workspace
   ```

2. Update the Hub: [deploy/hub/README.md](../hub/README.md), with a backup of its data first.
3. Run the command above.
4. Open the Cloud Pod in Helm. Until its owner does, it stays stopped and none of its automations run. That first use makes the new container on the old files, and gives them to its new user. Look whether your chats, tasks and files are there.
5. Get what was inside the old container. Files that agents made in chats without a folder are in `/app`, and the CLIs' logins and sessions in `/root`. The new pod doesn't have these, so the agent keeps the old container, stopped, as `helm-pod-<user>-old`. Don't start it: it would use the same `/data` as the new one. On the host, where `<user>` is in small letters in a container's name, and in a folder's as `<USER>`, as `ls /srv/helm-pods` shows it:

   ```bash
   docker diff helm-pod-<user>-old | grep -E '^[AC] /(app|root)'   # what was added or changed in it
   docker cp helm-pod-<user>-old:/app/<folder> /mnt/helm-efs/<USER>/workspace/
   sudo chown -R 1000:1000 /mnt/helm-efs/<USER>/workspace/<folder>
   ```

6. When nothing in the old containers and the copies is needed any more, remove them. The images from before this have no label that the agent could know them by:

   ```bash
   docker rm helm-pod-<user>-old
   sudo rm -r /srv/helm-pods.before /mnt/helm-efs.before
   docker image ls --filter dangling=true                          # the old images, unless Docker removed them itself
   docker image rm <id>
   ```

## A screen for desktop apps (planned, not built)

Chromium without a window did every web job we measured, so a pod has no screen. It would take one only for desktop and Electron apps, or to let the owner sign in to a website or watch. Measured in a pod on ARM:

- Xvnc, openbox, xdotool and ImageMagick's `import`: 158 MB in the image (43 MB to download). Debian has them for ARM and x86_64.
- The screen alone: 32 MB of memory, up in 0.1 s. Chromium with a window: 485 MB and 140 threads.
- One screen for each pod, started when it is first used and stopped when idle. Xvnc listens on a Unix socket only (`-rfbport -1 -rfbunixpath`), and helmd passes the picture on behind Helm's own login. Tools for the agent: screenshot, click, drag, type, key, scroll, list windows, start a program. Shells start without `DISPLAY`, or a stray line of Python in Bash (`import os`) starts ImageMagick's `import` and waits for a click.

## Test

`.github/workflows/cloud-pods.yml` runs `smoke.ts` on changes to these files, or by hand: it builds the images, starts Hub and agent with docker compose, has them make a pod, and checks the firewall, the CLIs, both browsers, many tabs, a Chromium that hangs, the synced folder, and that everything survives a restart, a stop and a new image, of which the old one is then removed.
