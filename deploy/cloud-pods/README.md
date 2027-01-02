# Cloud Pods

Always-on `helmd` for each person, in a container on a machine they share, with root for the asking inside it: any Ubuntu LTS machine, ARM or x86_64, rented or [in your office](#a-machine-in-your-office). On [AWS](#a-machine-on-aws) a script also rents the machine, with an elastic network disk for `/workspace`. Synced files are on the Hub, in S3 if you give it a bucket.

The machine should be for this alone. Nobody should run agents on it directly: one that becomes root there can read everybody's files, tokens and keys.

## What runs

The Cloud Pod Agent (`packages/hub/src/cloud-agent`) is a service of the machine, `helm-cloud-agent`. With Podman it makes two containers for each person, on a network only those two share:

| Container | What it is | How it runs |
| --- | --- | --- |
| `helm-pod-<user>` | `Dockerfile.pod`: helmd, Claude Code, Codex, Antigravity and Chromium | As the user `helm`, who may use `sudo` without a password. Published on `127.0.0.1` only. `seccomp.json` is Docker's default profile plus the user namespaces Chromium's sandbox needs. Nothing gets in without a token, not even from inside. |
| `helm-pod-<user>-browser` | [Blood Browser](https://github.com/context-dot-dev/blood-browser), pinned by digest in `server.ts`, for signed-out public pages | As nobody, read-only, no capabilities, folders, secrets or published port, 1 GB of memory and no swap. It wants a token and refuses private addresses. |

- **Browsers.** helmd finds Blood Browser through `HELM_PUBLIC_BROWSER_URL` (its CDP address) and `HELM_PUBLIC_BROWSER_TOKEN`. When it can't show a page (`packages/daemon/src/browser/public-page.ts` has the rule), the page opens in Chromium instead and the agent is told why. Blood Browser's encryption is unaudited, so agents are told never to type secrets there, and helmd refuses to type into its password fields. Chromium runs beside helmd, as the same user, and closes after 10 minutes without use. When it no longer answers, helmd starts it again. Above 20 tabs in one browser the one that was not used for longest closes, but no pinned one. Only Chromium's own sandbox is between a hostile page in it and what is in `/data`, including the vault.
- **Coding CLIs.** helmd points Claude Code and Codex at a provider of the Hub that the pod's owner may use and that answers, with the pod's own Hub key. It looks again when the Hub's list changes (it asks every 30 seconds) and every two minutes, so a change at the Hub needs no new container. A `codex` that is open in a terminal goes on with the old provider until it is started again. Somebody who signs in to a CLI in the pod gets its own settings back within those minutes, unless the owner chose the Hub first. Antigravity (`agy`) is also installed and runs through the Hub's Antigravity provider for the processes helmd starts (via a private settings folder under `/data`, leaving `$HOME/.gemini` untouched) unless the pod has its own Antigravity login.
- **Tools.** The image has what nearly every job needs, and fonts for all scripts. What is large or seldom needed (compilers, Go, PostgreSQL, ffmpeg, pandoc, Bun) agents install. `packages/daemon/src/agents/cloud-pod.ts` is the note that tells them all this: it has to stay true for `Dockerfile.pod`, and `smoke.ts` tries its promises. The list of tools and the idea of such a note come from [t3os](https://github.com/pingdotgg/t3os).
- **Installing.** `sudo apt-get install` works as in any Debian. `helm-packages` keeps the list of what was installed, and the downloads, in `/data/apt`, and puts it back into a new container in the background. Package sources under `/etc/apt` come back too. Nothing else outside `/data` and `/workspace` does: not `/etc`, `/var`, `sudo npm` or `sudo pip`. Without sudo, npm and uv install in the home folder, which is on `/data` and comes first on the PATH. The image's own CLIs, such as Codex, run with the image's own Node all the same.
- **Limits.** See [Room](#room). A pod also has 4096 processes at most. Linux counts threads there: helmd with Chromium and one page is about 170, each further tab about 14.
- **Out of memory.** Linux kills what agents started before helmd and its Chromium, so a runaway build doesn't take the chats with it. [Room](#room) has the order.
- **Updates.** The agent replaces a container whose image or settings changed: when it starts, every five minutes, and when its owner uses or ensures the pod, each time only if nothing is at work in it: no agent, App Builder edit, app action or automation, and no upload or other request on its way. A request in which nothing moved for two minutes counts as hung and is cut off. A command that Claude left running in the background, such as a server, counts as work until it ends or somebody presses Stop in that chat; agents are told to start servers in another way. Restart does it at once, also for a pod that hangs. So does a new Hub key, which the pod gets whenever its owner signs out a device: whoever had that device may have something running in it. The files stay. Once no container uses the old image, the agent removes that too. A new version of Blood Browser is downloaded first, within the same five minutes.
- **Stopped pods** start again when somebody uses them.
- **Deleted accounts.** When the Hub deletes an account, the agent removes both containers and the person's folders.
- **Synced folder.** `/workspace` is the owner's Cloud folder. helmd keeps its mark (`.helm-cloud-folder`) in it and its record of the last sync in `/data`. When the network disk isn't mounted, the pod gets an empty folder without the mark: it stops syncing, and nothing is deleted anywhere. Mount the disk and restart the pod; don't set the folder up again in Helm's settings.

## What keeps people apart

- **Users.** Each container has 65,536 user numbers on the machine that no login, no service and no other container has, and that nobody else ever gets, also after the pod is deleted. Its person gets them back with a new pod, because their files belong to them. Root in a pod is one of them: on the machine it is nobody. It has eight of the rights Linux divides root's power into, each because installing, a service or Chromium's sandbox failed without it (`ROOT_MAY` in `server.ts`), and only over what is the pod's own. It can't mount, load kernel modules, change kernel settings, or send packets with a made-up address. So Docker and Podman don't run in a pod. Listening on ports below 1024 and `ping` need no right there, because the network they count for is the pod's own.
- **Network.** `setup-host.sh` gives the machine a firewall table of its own (`/etc/helm-pods.nft`); without it the agent, and so every pod, doesn't start (`systemctl status helm-pods-firewall`). Pods reach the internet, and no private address: not the machine itself, the cloud's metadata address, the office network, Tailscale, or each other. The only exceptions are the DNS servers in `--dns` and the Hub in `--hub`. Podman's own rules also keep pods from each other, but those go when somebody clears the firewall with `iptables -F`; the table stays. Don't run `nft flush ruleset`: that takes the table too, until `sudo systemctl restart helm-pods-firewall`. Without the table a pod could read and change everybody's `/workspace` on AWS: its traffic has the machine's address, and EFS trusts that. The machine drops all IPv6 and all made-up addresses that come from containers, whatever their network is called. Computers with public addresses, also those of your own, are the internet to a pod.
- **Memory and disk.** See [Room](#room).
- **Not separated:** all pods share the machine's kernel, so a hole in it can lead out of a pod. That is fine for colleagues who trust each other, on a machine that gets its updates, and not for strangers.
- **Not limited:** how much a pod reads and writes, on the network or the disk. One that copies all day can make the others slow.

## Room

| | By default | In `/etc/helm-cloud.env` |
| --- | --- | --- |
| Most memory one pod can use, without swap | 4 GB, its public browser 1 GB | `HELM_CLOUD_POD_MEMORY` |
| What a pod counts as when new ones are placed, browser included | 2.5 GB | `HELM_CLOUD_POD_ROOM` (`2560m`) |
| Pods on the machine | as many as that makes of the memory all pods can use together (below), which Linux counts a little smaller than the shop: 5 on 16 GB, 10 on 32 GB, 23 on 64 GB | `HELM_CLOUD_MAX_PODS` |
| Processors one pod can use | 2 | `HELM_CLOUD_POD_CPUS` |
| A person's files: `/data`, and `/workspace` where it is on the same disk | 50 GB together, 5 million files | `HELM_CLOUD_POD_DISK` |
| What is installed or written elsewhere in the pod, until its next update | 20 GB | `HELM_CLOUD_POD_SYSTEM_DISK` |

Sizes are like `4g`, `1.5g` or `2560m`. After a change run `sudo systemctl restart helm-cloud-agent`. Each pod gets it once nothing is at work in it.

- **One pod is out of memory:** Linux kills in that pod only, one process after the other, until there is room. What agents started comes first, the largest of it before the rest. helmd and its Chromium come after all of that, unless one of their processes takes more by half of the pod's memory. So a small command of an agent can be killed although Chromium was what grew. Everything else goes on.
- **Many work at once:** an idle pod needs about 50 MB, so the limits together are more than the machine has. All pods together can use the machine's memory less an eighth (at least 1 GB, at most 4), which is for the machine itself, the agent and what you run there. When they reach that, Linux kills in the pods, and nowhere else, in the same order: what agents started in any pod, the largest first, whoever's it is, and only then what helmd started. The pods stay, and the work that was killed fails with exit code 137. If that happens, `journalctl -k | grep -i 'killed process'` shows what was killed, which need not be what took the memory: `sudo podman stats --no-stream` shows how much each pod has now. Take a larger machine or a smaller `HELM_CLOUD_POD_MEMORY`.
- **Processors** are shared out evenly when there are too few.
- **Disk.** The pods have a disk of their own, `/srv/helm`, with XFS, which counts what belongs to each person and refuses more, to root in a pod too. So nobody can fill it for the others or the machine's own disk, but all together can, if their limits add up to more than it has. When less than a tenth of it (at most 50 GB) is free, the machine takes no new pods and says so in its log and, at the next check, in the Hub under Cloud Pods. `sudo xfs_quota -xc 'report -ph' /srv/helm` shows who uses what: the small numbers are people, in the order they came, and the large ones containers. What to do when it is full is [below](#when-a-disk-is-full).
- **`/workspace` on EFS has no limit per person.** EFS grows with what is in it and has no such setting. Nobody can fill it for the others, but somebody can make it expensive: each GB costs money every month. `sudo du -hd1 /mnt/helm-efs` shows who uses it.

## When a disk is full

- **Somebody's own 50 GB:** their pod goes on, and so do the agents at work in it, but nothing can be written: no file, and no message in a chat either, so what an agent says meanwhile can be lost. Its chat then says that it failed, as soon as there is room again. helmd says it in its log (`sudo podman logs helm-pod-<user>`). They delete files in Helm. Should the pod start anew meanwhile, it gets 64 MB more for that, because helmd doesn't start without writing. It gets them again at each start as long as it is full, 16 times at most. After that, or to give somebody more: a larger `HELM_CLOUD_POD_DISK` (it counts for everybody), and `sudo systemctl restart helm-cloud-agent`. As the administrator you can also delete files yourself, in `/srv/helm/pods/<userId>/data` and `/srv/helm/workspaces/<userId>/workspace`.
- **The disk all pods share, `/srv/helm`:** the agent keeps a twentieth of it back (at most 4 GB, in `/srv/helm/pods/.reserve`), and uses that when the rest is taken. So pods can still be stopped, started and deleted, and signing out a device still ends what runs in the pod. But nobody in a pod can write more than they delete, and the Hub says so under Cloud Pods. Have people delete files, delete accounts that nobody needs, or enlarge the disk. Within five minutes after twice that much is free, all is as before.
- **The machine's own disk** has none of this on it. `journalctl --disk-usage` and `/var/log` are where to look.

## Where files are

- **`/data`, in `/srv/helm/pods/<userId>/data`, on a fast local disk:** SQLite WAL (`helm.db`), secrets, Chromium profile, installed packages (`/data/apt`), and the home folder (`/data/home`) with the CLIs' logins and sessions.
- **`/workspace`, in `/srv/helm/workspaces/<userId>/workspace`, or `/mnt/helm-efs/<userId>/workspace` on AWS:** where agents start when their chat has no other folder. EFS One Zone grows by itself, and files unused for 14 days go to its cheaper Infrequent Access. On EFS, `sudo` can't write here or read helm's private files: EFS sees root in a pod as the nobody it is.
- **Images and containers, in `/srv/helm/containers`.**
- **Synced files, on the Hub (S3 with `HELM_HUB_S3_BUCKET`):** Content-addressed blob store on Helm Hub (default **20 GB per user**, editable in Hub Dashboard) keeping laptops (`~/Helm/Cloud`), Cloud Pods (`/workspace`), and Mobile in sync with fleet-wide live transfer status.

## Backup and restore

What to copy: `/srv/helm/pods` without `.reserve`, the `/workspace` folders (`/mnt/helm-efs` on AWS, `/srv/helm/workspaces` otherwise), `/var/lib/helm-cloud-agent` and `/etc/helm-cloud.env`, with owners as numbers (`rsync -aH --numeric-ids` or `tar --numeric-owner`). Copy from a snapshot of the disk, or while the agent and the pods are stopped (`sudo systemctl stop helm-cloud-agent && sudo podman stop -a`), because a database that is copied while it is in use can be broken; then start the agent again (`sudo systemctl start helm-cloud-agent`). The copy holds everybody's keys and logins, so keep it as safe as the machine.

- **Restore on the same machine:** stop the agent and pods (`sudo systemctl stop helm-cloud-agent && sudo podman stop -a`), put the four paths back with `--numeric-ids` or `--numeric-owner` (leaving `/srv/helm/pods/.reserve` absent or untouched), and run `sudo systemctl start helm-cloud-agent`. It starts the pods, and what you put back counts for each person's limit again.
- **Restore on a fresh machine:** set the new machine up with `setup-host.sh` first so `/srv/helm` is XFS with `pquota` and Podman, the firewall, Caddy and the images are in place. Then stop the agent (`sudo systemctl stop helm-cloud-agent`), put the four paths back with `--numeric-ids` or `--numeric-owner`, re-run `sudo /opt/helm/deploy/cloud-pods/setup-host.sh` if `/etc/helm-cloud.env` changed `--hub`, `--dns` or `--workspaces`, and run `sudo systemctl start helm-cloud-agent`. Because `/var/lib/helm-cloud-agent/agent-token.txt` comes back too, the Hub keeps using the same token once DNS (or `--eip`) points to the new machine; otherwise update the host's Agent URL in **Helm Hub → Cloud Pods**.

## Setting a machine up

`setup-host.sh` does it: Podman, the pods' disk, the firewall, security updates, and then it builds and starts Helm's images. The machine has no git, so the code and its version come from a checkout of Helm on your computer. It is for a login that may use `sudo` without a password; otherwise copy the files and run the script there:

```bash
git archive HEAD | ssh <user>@<machine> "sudo rm -rf /opt/helm/packages /opt/helm/apps; sudo mkdir -p /opt/helm && sudo tar -xf - -C /opt/helm && sudo /opt/helm/deploy/cloud-pods/setup-host.sh --version $(git describe --tags) --region office"
```

`deploy/cloud-pods/setup-host.sh --help` lists the other options. Most important is `--disk <device>`, an empty disk, partition or LVM volume for the pods. Without it they get a file on the system's disk, of four fifths of what is free.

**Registering the machine and the first employee:**

1. Read the machine's token: `sudo cat /var/lib/helm-cloud-agent/agent-token.txt`.
2. In **Helm Hub → Cloud Pods** (`https://<your-hub>/dashboard#cloud`), fill in **Region** (the `--region` name you chose), **Label**, **Agent URL** (`https://<domain>` with Caddy, or `http://<Tailscale address>:4444` over Tailscale) and **Agent shared secret token**, then click **Add host**. The Hub checks `/agent/health` right away and shows the machine's capacity. Auto places people on the nearest AWS region it knows, and elsewhere only when there is no room there, so choose non-AWS regions like `office` by name.
3. Add the first employee in **Helm Hub → People**, make sure at least one AI provider is set up under **Providers**, and either click **Provision** beside their name in **Cloud Pods** or let them open Helm (which provisions their pod on first use). `sudo podman ps` on the machine lists the running containers (`helm-pod-<userId>`, also shown in the **Container** column in **Cloud Pods**).

## A machine in your office

1. **Install Ubuntu Server LTS**, 24.04 or 26.04. Turn on disk encryption in the installer if somebody could carry the machine away: it then asks for the password at each start. The installer's own layout leaves most of a large disk unused, and that is right for the pods: `sudo lvcreate -l 100%FREE -n helm ubuntu-vg` makes a volume of it, for `--disk /dev/ubuntu-vg/helm` below.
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
5. **For rules of your own use `ufw`.** The script gives it what pods need to get out, whether it is on or not: `sudo ufw show added` lists it under "Helm Cloud Pods". After `sudo ufw reset` run the script again. Another firewall, such as firewalld, has to let `10.231.0.0/16` and `10.88.0.0/16` through: Helm's own table still refuses what pods may not reach.

Keeping it up to date:

- **Ubuntu and Caddy** get security updates by themselves, every day. Pods go on meanwhile. Podman gets them **only with [Ubuntu Pro](https://ubuntu.com/pro)**, because Ubuntu has it in its "universe": without Pro this way of separating people gets worse over time. Run `sudo pro attach <token>` once. `setup-host.sh` says so as long as it is missing.
- **The kernel** is what separates people, and a new one only counts after a restart. Nothing restarts the machine by itself, because that stops everybody's agents. Look once a week, and choose a quiet moment: `[ -e /run/reboot-required ] && sudo reboot`. The pods that ran come back by themselves, and those that were stopped stay so.
- **Helm**: see [Update](#update).

**Not on t3os.** It is made for one person's agents on a whole computer: they can become root there, and its own security notes say to let only people you trust on it. Any of them could read every pod. It also lets pods reach the office network. It is a good system for one of your *own* computers, with helmd installed directly ([installation](../../docs/installation.md)). Call the service `helmd.service`, with t3os's tool folders (`~/.vite-plus/bin`) in its `PATH`, and in Tailscale's access rules keep that computer from opening connections to your others: paired with them, it holds a key that they accept as yours. If one PC has to do both, run two virtual machines on it. We have not tried Helm on t3os.

## A machine on AWS

An EC2 machine (`m7g.4xlarge`, 16 vCPU, 64 GB, for about 20 people) with a 500 GB disk for the pods, EFS One Zone for `/workspace` and an S3 bucket for the Hub. Needs AWS CLI credentials, a default VPC in the region, and `~/.ssh/id_ed25519.pub` or `~/.ssh/id_rsa.pub` (or `--key-name <existing>`):

```bash
./deploy/cloud-pods/provision-aws.sh \
  --region us-east-1 \
  --domain us-east-1.pods.example.com \
  --hub-ip 203.0.113.10 \
  --eip <allocation id>
```

`--eip` is for an elastic address, which you get once with `aws ec2 allocate-address --region us-east-1 --query AllocationId --output text`. Your DNS name then stays right when the machine is stopped, gets larger or is replaced. Without it the address is another one after each stop.

It prints the machine's public IP, instance id, S3 bucket name and the command that sets the machine up. Point the DNS A record to that IP first (unproxied) so Caddy can issue its certificate, then run the printed setup command. The machine is called `helm-pods-<region>` in AWS. Run the script again and it finds that one, and starts it if it was stopped. A machine from v0.2.18, `helm-cloud-host-<region>`, is left as it is, and costs money until you delete it in AWS. Ubuntu Pro costs extra there, a few percent of the machine's price. When the disk gets full, enlarge the volume in AWS and run `sudo xfs_growfs /srv/helm`: pods go on meanwhile. Then set `HELM_HUB_S3_BUCKET` and `HELM_HUB_S3_REGION` on your Hub and register the host in **Helm Hub → Cloud Pods** (`https://<your-hub>/dashboard#cloud`) with Agent URL `https://<domain>` and the token from `sudo cat /var/lib/helm-cloud-agent/agent-token.txt`.

**A bigger machine.** Files, pods and settings stay. Choose a quiet moment, because everybody's agents stop for some minutes, and a type with the same kind of processor (`m7g.8xlarge`, but not `m7i.8xlarge`):

```bash
aws ec2 stop-instances --region us-east-1 --instance-ids <instance id>
aws ec2 wait instance-stopped --region us-east-1 --instance-ids <instance id>
aws ec2 modify-instance-attribute --region us-east-1 --instance-id <instance id> --instance-type Value=m7g.8xlarge
```

Then run `provision-aws.sh` again with the same options: it starts the machine. Without `--eip`, change the address in DNS. The pods that ran come back by themselves, and the machine takes as many as its new memory has room for, unless `HELM_CLOUD_MAX_PODS` says otherwise (click **Check** in **Helm Hub → Cloud Pods** to refresh the displayed capacity right away).

## Update

On your computer, in a checkout of Helm:

```bash
git fetch --tags && git checkout <tag of the release>
```

Then run the command from [Setting a machine up](#setting-a-machine-up). It may leave out `--region` and the other options: the machine remembers them. To set it up again with the version it has, run `sudo /opt/helm/deploy/cloud-pods/setup-host.sh` there. The agent then moves each running pod as soon as nothing is at work in it, and a stopped one when its owner uses it. `sudo podman exec helm-pod-<userId> helmd --version` on the machine says what a pod runs (`sudo podman ps` lists the container names). Helm itself doesn't offer to update a Cloud Pod.

Everything is built anew each time, so that it has Debian's security updates of today. It takes some minutes, and the pods go on until it is done.

## A screen for desktop apps (planned, not built)

Chromium without a window did every web job we measured, so a pod has no screen. It would take one only for desktop and Electron apps, or to let the owner sign in to a website or watch. Measured in a pod on ARM:

- Xvnc, openbox, xdotool and ImageMagick's `import`: 158 MB in the image (43 MB to download). Debian has them for ARM and x86_64.
- The screen alone: 32 MB of memory, up in 0.1 s. Chromium with a window: 485 MB and 140 threads.
- One screen for each pod, started when it is first used and stopped when idle. Xvnc listens on a Unix socket only (`-rfbport -1 -rfbunixpath`), and helmd passes the picture on behind Helm's own login. Tools for the agent: screenshot, click, drag, type, key, scroll, list windows, start a program. Shells start without `DISPLAY`, or a stray line of Python in Bash (`import os`) starts ImageMagick's `import` and waits for a click.

## Test

`.github/workflows/cloud-pods.yml` runs `smoke.ts` on changes to these files, or by hand: it sets a machine up with `setup-host.sh`, starts a Hub, and has them make pods for two people. `smoke-apart.ts` then tries in one pod, as Helm's user and again as root, what must not work: the other pod, the machine, private addresses, the kernel. It also checks the limits, what happens when a disk is full, a pod that was deleted and made again, files from a backup, an agent that is restarted in the middle of that, other rules in the firewall, installing packages, the tools that agents are told of, the CLIs, both browsers, many tabs, a Chromium that hangs, the synced folder, and that everything survives a restart, a stop, a start of the machine and a new image, of which the old one is then removed.
