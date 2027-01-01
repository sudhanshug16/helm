# Cloud Pods

Always-on `helmd` for each person, in a container on a machine they share: any Ubuntu LTS machine, ARM or x86_64, rented or [in your office](#a-machine-in-your-office). On [AWS](#a-machine-on-aws) a script also rents the machine, with an elastic network disk for `/workspace`. Synced files are on the Hub, in S3 if you give it a bucket.

Nobody should run agents on the machine itself: one that becomes root there can read everybody's files, tokens and keys.

## What runs

The Cloud Pod Agent (`packages/hub/src/cloud-agent`) makes two containers for each person, on a network only those two share:

| Container | What it is | How it runs |
| --- | --- | --- |
| `helm-pod-<user>` | `Dockerfile.pod`: helmd, Claude Code, Codex and Chromium | As a user number of the person's own (70000 and up), without new privileges or swap, published on `127.0.0.1` only. `seccomp.json` is Docker's default profile plus the user namespaces Chromium's sandbox needs. Nothing gets in without a token, not even from inside. |
| `helm-pod-<user>-browser` | [Blood Browser](https://github.com/context-dot-dev/blood-browser), pinned by digest in `server.ts`, for signed-out public pages | As nobody, read-only, no capabilities, folders, secrets or published port, 1 GB of memory and no swap. It wants a token and refuses private addresses. |

- **Browsers.** helmd finds Blood Browser through `HELM_PUBLIC_BROWSER_URL` (its CDP address) and `HELM_PUBLIC_BROWSER_TOKEN`. When it can't show a page (`packages/daemon/src/browser/public-page.ts` has the rule), the page opens in Chromium instead and the agent is told why. Blood Browser's encryption is unaudited, so agents are told never to type secrets there, and helmd refuses to type into its password fields. Chromium runs beside helmd, as the same user, and closes after 10 minutes without use. When it no longer answers, helmd starts it again. Above 20 tabs in one browser the one that was not used for longest closes, but no pinned one. Only Chromium's own sandbox is between a hostile page in it and what is in `/data`, including the vault.
- **Coding CLIs.** When the Hub has a Claude or Codex provider, helmd points the CLI at it when it starts, with the pod's own Hub key. Otherwise the CLI uses its own login.
- **Limits.** A pod gets `HELM_CLOUD_POD_MEMORY` and `HELM_CLOUD_POD_CPUS`, 4 GB without swap and 2 by default, and 4096 processes. Linux counts threads there: helmd with Chromium and one page is about 170, each further tab about 14.
- **Updates.** The agent replaces a container whose image or settings changed: when it starts, every five minutes, and when its owner uses or ensures the pod, each time only if nothing is at work in it: no agent, App Builder edit, app action or automation, and no upload or other request on its way. A request in which nothing moved for two minutes counts as hung and is cut off. Restart does it at once, also for a pod that hangs. So does a new Hub key, which the pod gets whenever its owner signs out a device: whoever had that device may have something running in it. The files stay. Once no container uses the old image, the agent removes that too. A new version of Blood Browser is downloaded first, within the same five minutes.
- **Stopped pods** start again when somebody uses them.
- **Deleted accounts.** When the Hub deletes an account, the agent removes both containers, the old one and the person's folders.
- **Synced folder.** `/workspace` is the owner's Cloud folder. helmd keeps its mark (`.helm-cloud-folder`) in it and its record of the last sync in `/data`. When the network disk isn't mounted, the pod gets an empty folder without the mark: it stops syncing, and nothing is deleted anywhere. Mount the disk and restart the pod; don't set the folder up again in Helm's settings.

## What keeps people apart

- **Network.** `setup-host.sh` gives the machine a firewall table of its own (`/etc/helm-pods.nft`), loaded before Docker starts; without it Docker doesn't start (`systemctl status helm-pods-firewall`). Pods reach the internet, and no private address: not the machine itself, the cloud's metadata address, the office network, Tailscale, or each other. The only exceptions are the DNS servers in `--dns` and the Hub in `--hub`. Without the table a pod could read and change everybody's `/workspace` on AWS: its traffic has the machine's address, and EFS trusts that. Pods have no IPv6. Computers with public addresses, also those of your own, are the internet to a pod.
- **Users.** Each pod runs as a user number that no login of the machine has, and no other pod. Its folders belong to it. An existing pod gets its number, and its folders with it, with its next container; with many files on a network disk that one start takes longer.
- **Memory.** A pod can use 4 GB and its public browser 1 GB, without swap. The machine takes as many pods as that fits its memory, less 1 GB for the system: 5 on 32 GB, 12 on 64 GB. It tells the Hub. Most pods use far less most of the time; to allow more of them, set `HELM_CLOUD_MAX_PODS` in `deploy/cloud-pods/.env` and run `setup-host.sh` again. `HELM_CLOUD_POD_MEMORY` changes the 4 GB.
- **Disk.** There is **no limit per person**: one can still fill the disk for everybody on it. When less than a tenth of a disk (at most 50 GB) is free, the machine takes no new pods, and says so in its log and, at the next check, in the Hub under Cloud Pods. Existing pods go on. `sudo du -xhd1 /srv/helm-pods /srv/helm-workspaces` shows who uses it. The disk with Docker's own data is only watched if it is the same one.
- **Not separated:** all pods share the machine's kernel. That is fine for colleagues who trust each other, and not for strangers.

## Where files are

- **`/data`, in `/srv/helm-pods/<userId>/data`, on a fast local disk:** SQLite WAL (`helm.db`), secrets, Chromium profile, and the home folder (`/data/home`) with the CLIs' logins and sessions.
- **`/workspace`, in `/srv/helm-workspaces/<userId>/workspace`, or `/mnt/helm-efs/<userId>/workspace` on AWS:** where agents start when their chat has no other folder. EFS One Zone grows by itself, and files unused for 14 days go to its cheaper Infrequent Access.
- **Synced files, on the Hub (S3 with `HELM_HUB_S3_BUCKET`):** Content-addressed blob store on Helm Hub (default **20 GB per user**, editable in Hub Dashboard) keeping laptops (`~/Helm/Cloud`), Cloud Pods (`/workspace`), and Mobile in sync with fleet-wide live transfer status.

## Setting a machine up

`setup-host.sh` does it: Docker, the firewall, folders, security updates, and then it builds and starts Helm's images. The machine has no git, so the code and its version come from a checkout of Helm on your computer. It is for a login that may use `sudo` without a password; otherwise copy the files and run the script there:

```bash
git archive HEAD | ssh <user>@<machine> "sudo rm -rf /opt/helm/packages /opt/helm/apps; sudo mkdir -p /opt/helm && sudo tar -xf - -C /opt/helm && sudo /opt/helm/deploy/cloud-pods/setup-host.sh --version $(git describe --tags) --region office"
```

`--help` lists the other options. Then register the machine in **Helm Hub → Cloud Pods** with the token it says where to find. The region can be any name. Auto places people on the nearest AWS region it knows, and elsewhere only when there is no room there, so choose `office` by name for the others.

## A machine in your office

1. **Install Ubuntu Server LTS**, 24.04 or 26.04. Turn on disk encryption in the installer if somebody could carry the machine away: it then asks for the password at each start. Give `/` the whole disk: everything is on it, and the installer's own layout leaves most of a large disk unused.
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
- **Helm**: see [Update](#update).

**Not on t3os.** It is made for one person's agents on a whole computer: they can become root there, and its own security notes say to let only people you trust on it. Any of them could read every pod. It also lets pods reach the office network. It is a good system for one of your *own* computers, with helmd installed directly ([installation](../../docs/installation.md)). Call the service `helmd.service`, with t3os's tool folders (`~/.vite-plus/bin`) in its `PATH`, and in Tailscale's access rules keep that computer from opening connections to your others: paired with them, it holds a key that they accept as yours. If one PC has to do both, run two virtual machines on it. We have not tried Helm on t3os.

## A machine on AWS

An EC2 machine (`m7g.2xlarge`, 8 vCPU, 32 GB) with EFS One Zone for `/workspace` and an S3 bucket for the Hub:

```bash
./deploy/cloud-pods/provision-aws.sh \
  --region us-east-1 \
  --domain us-east-1.pods.noscrubs.dev \
  --hub-ip 34.232.38.131
```

It prints the command that sets the machine up. Then configure `HELM_HUB_S3_BUCKET` on `helm.noscrubs.dev` and register the host in **Helm Hub → Cloud Pods** (`https://helm.noscrubs.dev/dashboard#cloud`).

## Update

On your computer, in a checkout of Helm:

```bash
git fetch --tags && git checkout <tag of the release>
```

Then run the command from [Setting a machine up](#setting-a-machine-up). It may leave out `--region` and the other options: the machine remembers them. The agent then moves each running pod as soon as nothing is at work in it, and a stopped one when its owner uses it. `sudo docker exec helm-pod-<user> helmd --version` on the machine says what a pod runs. Helm itself doesn't offer to update a Cloud Pod.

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
3. Run the command from [Setting a machine up](#setting-a-machine-up), with `--region us-east-1 --workspaces /mnt/helm-efs`. This time the machine has nothing to remember yet.
4. Open the Cloud Pod in Helm. Until its owner does, it stays stopped and none of its automations run. That first use makes the new container on the old files, and gives them to its new user. Look whether your chats, tasks and files are there.
5. Get what was inside the old container. Files that agents made in chats without a folder are in `/app`, and the CLIs' logins and sessions in `/root`. The new pod doesn't have these, so the agent keeps the old container, stopped, as `helm-pod-<user>-old`. Don't start it: it would use the same `/data` as the new one. On the host, where `<user>` is in small letters in a container's name, and in a folder's as `<USER>`, as `sudo ls /srv/helm-pods` shows it:

   ```bash
   docker diff helm-pod-<user>-old | grep -E '^[AC] /(app|root)'   # what was added or changed in it
   docker cp helm-pod-<user>-old:/app/<folder> /mnt/helm-efs/<USER>/workspace/
   sudo chown -R --reference=/mnt/helm-efs/<USER>/workspace /mnt/helm-efs/<USER>/workspace/<folder>
   ```

6. When nothing in the old containers and the copies is needed any more, remove them. The images from before this have no label that the agent could know them by:

   ```bash
   docker rm helm-pod-<user>-old
   sudo rm -r /srv/helm-pods.before /mnt/helm-efs.before
   docker image ls --filter dangling=true                          # the old images, unless Docker removed them itself
   docker image rm <id>
   ```

## Test

`.github/workflows/cloud-pods.yml` runs `smoke.ts` on changes to these files, or by hand: it sets a machine up with `setup-host.sh`, starts a Hub, has them make pods, and checks that these reach only what they should, the CLIs, both browsers, many tabs, a Chromium that hangs, the synced folder, and that everything survives a restart, a stop and a new image, of which the old one is then removed.
