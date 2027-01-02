# Multi-Machine Mesh, Pods & Companions

Helm works standalone on a single computer with no cloud server. When you add more machines (a Linux devbox, a second laptop, an Android phone), each machine runs a pod (`helm d`) and syncs over Tailscale.

## Single machine vs multi-machine mesh

- **Single machine:** Open the Helm app (it starts its bundled `helmd` on `http://127.0.0.1:4242`) or run `helm d`. Everything stays in `~/.helm/helm.db`.
- **Multi-machine mesh:** When Tailscale is up, plain `helm d` automatically listens on both `127.0.0.1:4242` and this machine's Tailscale IPv4 (`100.x.y.z:4242`) — never on LAN or public interfaces. All tailnet requests require the owner token.

```sh
helm d
# helmd 0.1.125 listening on http://127.0.0.1:4242 and http://100.x.y.z:4242 (tailnet)
```

Set `HELM_HOST=127.0.0.1` to stay loopback-only, or `HELM_TAILSCALE=0` to disable Tailscale binding.

## Pairing two computers

1. On your first machine, create a one-time pairing code (valid 10 minutes, works once):
   - **In Helm:** **Settings → Computers → Add a computer**
   - **API / CLI:** call `mesh.ticket.create({ kind: "computer" })` (returns `helm-pair:<base64url>`)
2. On the second machine (e.g. a headless Linux devbox or second Mac):
   ```sh
   helm join 'helm-pair:...'
   ```
   Or in Helm on that machine: **Settings → Computers → Add a computer → Enter a code** and paste the pairing code.

`helm join` exchanges the one-time ticket at `/api/pair/exchange`, adopts the mesh token, heartbeats the peer, and syncs the task graph, threads, memory, and settings live both ways (if `helm d` isn't running yet, it exchanges the ticket and writes `~/.helm/mesh-peers.json` and `~/.helm/credentials.json` so the next `helm d` connects automatically).

## A turn that outlives its computer

When your computers are connected to the same Helm Hub, a turn goes on when its computer goes to sleep: another one continues from the last finished step, and the first one shows the result when it wakes up. **Settings → Pods & Mesh → Which computer works** sets the order, and **Run on** in a chat, task or schedule chooses either **Only this computer** (wait for it) or **This one first** (prefer it, then follow the owner's order).

Only the Hub decides who works on a turn, so that two computers never do the same work:

- A computer that says it goes to sleep frees its turns at once. One that falls silent does so after 45 seconds. A Hub that was just started waits that long first.
- A computer that gets no answer from the Hub for 30 seconds stops its turns where they are, and the chat says "Waiting for Helm Hub". They go on when the Hub answers. **Go on here** does not wait, and then another computer may be doing the same.
- A single computer waits for nobody. Without a Hub, or connected only directly, a turn never moves: the chat says which computer it waits for.

## Schedules, reminders and events

Schedules, one-time reminders and event triggers live in one synced list (`triggers.*`) driven by a single clock:

- **With a Hub:** when a trigger is due or an event arrives, any online computer writes the deterministic turn held by `NOBODY`, and the Hub awards it to the first computer in order that claims it. If the Hub is unreachable, nobody starts due turns; if it answers within 2 hours, the turn runs late (and the agent is told how late), otherwise it is recorded as missed.
- **Without a Hub:** only the trigger's **home computer** writes and starts its turns; other paired computers wait and show which computer it waits for. Moving a schedule's home while its registered home computer is unreachable is refused until that computer is switched on or removed from Helm.
- **No anchor election:** pods no longer elect an anchor lease. Single-computer background duties (Slack Socket Mode, GitHub PR polling, Hub event polling, overdue checks) run on the online computer with the lowest pod id (among computers the Hub hears when a Hub is connected).

## Opening Helm on another computer's pod

Each of Helm's pages talks to the pod it came from, and waits for that one when it is down. Helm in Ardia is always this computer's pod. To use another one, open its own pages in a browser over Tailscale (`http://100.x.y.z:4242/app/`) and enter the owner token from `helm d --print-token` when it asks.

Only a pod started by the Helm app has pages. A headless `helm d` answers 404 there, unless `HELM_WEB_DIR` names a folder with Helm's built interface (`apps/desktop/dist`).

## Companion apps

- **Phone access boundaries:** A paired phone gets its own revocable device key (`hp_...`). It can do everything its pages do (chats, tasks, apps, schedules, synced files, approvals, dictation, setting secrets, and removing itself). In chat, a phone asks an AI on your computer, and that AI can run programs on your behalf — that is the purpose of chatting from your phone. However, the phone's own key can never mint pairing tickets, obtain the shared `meshToken`, read secrets back, inspect or remove other devices, change auto-update settings, run local programs or MCP servers directly, or reach `/mcp` or desktop-only routes. Removing the phone revokes its key across all paired computers and immediately closes every open connection it started.
- **Outside-event turns:** Running programs during a turn started by an outside event (such as Slack, GitHub, or a webhook) stays allowed as in v0.2.25, because acting on incoming events is what those agents are for; lasting changes (schedules, habits, memory rules, apps, automations, connections) wait for your confirmation card.
- **Android sideload app:** Download the APK from [GitHub Releases](https://github.com/sudhanshug16/helm/releases/latest) and pair it with your pod's Tailscale URL and owner token. Supports tasks and chats plus the Android Control Bridge (SMS & Accessibility). Details: [apps/mobile/README.md](../apps/mobile/README.md).
- **Headless Linux pods:** See [docs/installation.md](installation.md#cli--daemon-only--headless-linux) for `--cli-only` installation and a `systemd` unit file.
