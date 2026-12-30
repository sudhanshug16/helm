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

## Pairing two pods

1. On your first machine, copy its join code:
   - **In Helm:** **Settings → Pods & Mesh → Copy join code**
   - **API / CLI:** call `mesh.join_info` (returns `helm-mesh:<base64url>`)
2. On the second machine (e.g. a headless Linux devbox or second Mac):
   ```sh
   helm join 'helm-mesh:...'
   ```
   Or in Helm on that machine: **Settings → Pods & Mesh → Add pod** and paste the join code.

`helm join` adopts the mesh token, heartbeats the peer, and syncs the task graph, threads, memory, and settings live both ways (if `helm d` isn't running yet, it writes `~/.helm/mesh-peers.json` and `~/.helm/credentials.json` so the next `helm d` connects automatically).

## Opening Helm on another computer's pod

Each of Helm's pages talks to the pod it came from, and waits for that one when it is down. Helm in Ardia is always this computer's pod. To use another one, open its own pages in a browser over Tailscale (`http://100.x.y.z:4242/app/`) and enter the owner token from `helm d --print-token` when it asks.

Only a pod started by the Helm app has pages. A headless `helm d` answers 404 there, unless `HELM_WEB_DIR` names a folder with Helm's built interface (`apps/desktop/dist`).

## Companion apps

- **Android sideload app:** Download the APK from [GitHub Releases](https://github.com/sudhanshug16/helm/releases/latest) and pair it with your pod's Tailscale URL and owner token. Supports tasks and chats plus the Android Control Bridge (SMS & Accessibility). Details: [apps/mobile/README.md](../apps/mobile/README.md).
- **Chrome Companion extension:** Install via `install.sh --with-chrome-ext` or download the ZIP from [GitHub Releases](https://github.com/sudhanshug16/helm/releases/latest), load unpacked in `chrome://extensions`, and pair with the Chrome token from `helm d --print-token`. Details: [apps/chrome-extension/README.md](../apps/chrome-extension/README.md).
- **Headless Linux pods:** See [docs/installation.md](installation.md#cli--daemon-only--headless-linux) for `--cli-only` installation and a `systemd` unit file.
