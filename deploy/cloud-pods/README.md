# Cloud Pods

Always-on `helmd` for each person, in a container on a machine they share: any Ubuntu LTS machine, ARM or x86_64, rented or [in your office](#a-machine-in-your-office). On [AWS](#a-machine-on-aws) a script also rents the machine, with an elastic network disk for `/workspace`. Synced files are on the Hub, in S3 if you give it a bucket.

Nobody should run agents on the machine itself: one that becomes root there can read everybody's files, tokens and keys.

## What runs

The Cloud Pod Agent (`packages/hub/src/cloud-agent`) makes two containers for each person, on a network only those two share:

| Container | What it is | How it runs |
| --- | --- | --- |
| `helm-pod-<user>` | `Dockerfile.pod`: helmd, Claude Code, Codex and Chromium | As a user number of the person's own (70000 and up), without new privileges or swap, published on `127.0.0.1` only. `seccomp.json` is Docker's default profile plus the user namespaces Chromium's sandbox needs. Nothing gets in without a token, not even from inside. |
| `helm-pod-<user>-browser` | [Blood Browser](https://github.com/context-dot-dev/blood-browser), pinned by digest in `server.ts`, for signed-out public pages | As nobody, read-only, no capabilities, folders, secrets or published port, 1 GB of memory and no swap. It wants a token and refuses private addresses. |

- **Browsers.** helmd finds Blood Browser through `HELM_PUBLIC_BROWSER_URL` (its CDP address) and `HELM_PUBLIC_BROWSER_TOKEN`. When it can't show a page (`packages/daemon/src/browser/public-page.ts` has the rule), the page opens in Chromium instead and the agent is told why. Blood Browser's encryption is unaudited, so agents are told never to type secrets there, and helmd refuses to type into its password fields. Chromium runs beside helmd, as the same user, and closes after 10 minutes without use. Only its own sandbox is between a hostile page in it and what is in `/data`, including the vault.
- **Coding CLIs.** When the Hub has a Claude or Codex provider, helmd points the CLI at it when it starts, with the pod's own Hub key. Otherwise the CLI uses its own login.
- **Updates.** The agent replaces a container whose image or settings changed: when it starts, every five minutes, and when its owner uses or ensures the pod, each time only if nothing is at work in it: no agent, App Builder edit, app action or automation. Restart does it at once, also for a pod that hangs. The files stay. A new version of Blood Browser is downloaded first, within the same five minutes.
- **Stopped pods** start again when somebody uses them.
- **Synced folder.** `/workspace` is the owner's Cloud folder. helmd keeps its mark (`.helm-cloud-folder`) in it and its record of the last sync in `/data`. When the network disk isn't mounted, the pod gets an empty folder without the mark: it stops syncing, and nothing is deleted anywhere. Mount the disk and restart the pod; don't set the folder up again in Helm's settings.

## What keeps people apart

- **Network.** `setup-host.sh` gives the machine a firewall table of its own (`/etc/helm-pods.nft`), loaded before Docker starts; without it Docker doesn't start. Pods reach the internet, and no private address: not the machine itself, the cloud's metadata address, the office network, Tailscale, or each other. The only exceptions are the DNS servers in `--dns` and the Hub in `--hub`. Pods have no IPv6. Computers with public addresses, also those of your own, are the internet to a pod.
- **Users.** Each pod runs as a user number that no login of the machine has, and no other pod. Its folders belong to it. An existing pod gets its number, and its folders with it, with its next container; with many files on a network disk that one start takes longer.
- **Memory.** A pod can use 4 GB and its public browser 1 GB, without swap. The machine takes as many pods as that fits its memory, less 1 GB for the system: 5 on 32 GB, 12 on 64 GB. It tells the Hub. Most pods use far less most of the time; to allow more of them, set `HELM_CLOUD_MAX_PODS` in `deploy/cloud-pods/.env` and run `setup-host.sh` again. `HELM_CLOUD_POD_MEMORY` changes the 4 GB.
- **Disk.** There is **no limit per person**: one can still fill the disk for everybody on it. When less than a tenth of a disk (at most 50 GB) is free, the machine takes no new pods, and says so in its log and, at the next check, in the Hub under Cloud Pods. Existing pods go on. `sudo du -xhd1 /srv/helm-pods /srv/helm-workspaces` shows who uses it. The disk with Docker's own data is only watched if it is the same one.
- **Not separated:** all pods share the machine's kernel. That is fine for colleagues who trust each other, and not for strangers.

## Where files are

- **`/data`, in `/srv/helm-pods/<userId>/data`, on a fast local disk:** SQLite WAL (`helm.db`), secrets, Chromium profile, and the home folder (`/data/home`) with the CLIs' logins and sessions.
- **`/workspace`, in `/srv/helm-workspaces/<userId>/workspace`, or `/mnt/helm-efs/<userId>/workspace` on AWS:** where agents start when their chat has no other folder. EFS One Zone grows by itself, and files unused for 14 days go to its cheaper Infrequent Access.
- **Synced files, on the Hub (S3 with `HELM_HUB_S3_BUCKET`):** Content-addressed blob store on Helm Hub (default **20 GB per user**, editable in Hub Dashboard) keeping laptops (`~/Helm/Cloud`), Cloud Pods (`/workspace`), and Mobile in sync with fleet-wide live transfer status.

## Setting a machine up

`setup-host.sh` does it: Docker, the firewall, folders, security updates, and then it builds and starts Helm's images. From a checkout of Helm, with the address of the machine:

```bash
git archive HEAD | ssh <user>@<machine> "sudo mkdir -p /opt/helm && sudo tar -xf - -C /opt/helm && sudo /opt/helm/deploy/cloud-pods/setup-host.sh --version $(git describe --tags) --region office"
```

Run the same again to update; it remembers its settings, and `--help` lists them. Then register the machine in **Helm Hub → Cloud Pods** with the token it says where to find. The region can be any name. Auto places people on the nearest AWS region it knows, and elsewhere only when there is no room there, so choose `office` by name for the others.

## A machine in your office

1. **Install Ubuntu Server LTS**, 24.04 or 26.04. Turn on disk encryption in the installer if somebody could carry the machine away: it then asks for the password at each start. Put most of the disk on `/`, or mount a second one at `/srv` and `/var/lib/docker` before you go on.
2. **Have the Hub reach it.** The Hub calls the machine, never the other way round, and your router lets nobody in. With [Tailscale](https://tailscale.com/download/linux) on both it works without opening anything:
   ```bash
   sudo tailscale serve --bg --tcp 4444 tcp://127.0.0.1:4444   # on the office machine
   ```
   The agent's URL for the Hub is then `http://<Tailscale address of the office machine>:4444`. Tailscale encrypts it. Everybody on your tailnet can open that port, and the agent's token is what stops them, so allow it to the Hub's machine only in Tailscale's access rules. There, also keep the office machine from opening connections to your other computers. Without Tailscale, give the machine a public name, forward ports 80 and 443 to it, and add `--domain <name>` to the command below.
3. **Set it up** with the command above. Pods must reach the Hub too:
   - The Hub has a public address: nothing to do.
   - The Hub's URL (`HELM_HUB_PUBLIC_URL`) leads to a private address, such as over Tailscale or in the office, or to this same machine: add `--hub <address>:<port>`, with the address as a number. The name in the URL then works in pods too. It has to stay that address: Tailscale's do, and your router can fix others.
   - Your network lets only its own DNS server through: add `--dns <address>`.
4. **If the office or a VPN uses `10.231.0.0/16`**, change one of them: pods' networks are in there.

Keeping it up to date:

- **Ubuntu, Docker and Caddy** get security updates by themselves, every day. Pods keep running through a small Docker update. A bigger one can restart them, and with them whatever agents were doing.
- **The kernel** is what separates people, and a new one only counts after a restart. Nothing restarts the machine by itself, because that stops everybody's agents. Look once a week, and choose a quiet moment: `[ -e /run/reboot-required ] && sudo reboot`. Pods come back by themselves.
- **Helm** is updated by running the setup again.

**Not on t3os.** It is made for one person's agents on a whole computer: they can become root there, and its own security notes say to let only people you trust on it. Any of them could read every pod. It also lets pods reach the office network. It is a good system for one of your *own* computers, with helmd installed directly ([installation](../../docs/installation.md)). Call the service `helmd.service`, with t3os's tool folders (`~/.vite-plus/bin`) in its `PATH`, and in Tailscale's access rules keep that computer from opening connections to your others: paired with them, it holds a key that they accept as yours. If one PC has to do both, run two virtual machines on it. We have not tried Helm on t3os.

## A machine on AWS

An EC2 machine (`m7g.2xlarge`, 8 vCPU, 32 GB) with EFS One Zone for `/workspace` and an S3 bucket for the Hub:

```bash
./deploy/cloud-pods/provision-aws.sh \
  --region us-east-1 \
  --domain us-east-1.pods.noscrubs.dev \
  --hub-ip 34.232.38.131
```

It prints the command that sets the machine up; run that again to update. Then configure `HELM_HUB_S3_BUCKET` on `helm.noscrubs.dev` and register the host in **Helm Hub → Cloud Pods** (`https://helm.noscrubs.dev/dashboard#cloud`).

Update the Hub and the agent together. A pod from before they knew each other's settings is set up again, on its old files, the next time its owner uses it. Those pods also had files inside the container: what agents made in chats without a folder is in `/app`, and the CLIs' logins and sessions are in `/root`. The new pod doesn't have these, so the old container is not removed but stopped and kept as `helm-pod-<user>-old`. Don't start it: it would use the same `/data` as the new one. On the host:

```bash
docker diff helm-pod-<user>-old | grep -E '^[AC] /(app|root)'   # what was added or changed in it
docker cp helm-pod-<user>-old:/app/<folder> /mnt/helm-efs/<user>/workspace/
chown -R --reference=/mnt/helm-efs/<user>/workspace /mnt/helm-efs/<user>/workspace/<folder>
docker rm helm-pod-<user>-old                                   # when nothing in it is needed any more
```

## Test

`.github/workflows/cloud-pods.yml` runs `smoke.ts` on changes to these files, or by hand: it sets a machine up with `setup-host.sh`, starts a Hub, has them make pods, and checks that these reach only what they should, the CLIs, both browsers, the synced folder, and that everything survives a restart, a stop and a new image.
