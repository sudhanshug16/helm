# Helm Mobile

From the monorepo root, run `bun install` followed by `bun run --filter @helm/mobile dev`. Pair a Helm pod from the Device tab to load your inbox, board, and chat.

Build the native Android app with `HELM_BUILD_FLAVOR=play bun run expo prebuild --platform android` followed by `bun run android` from this directory. Set `HELM_BUILD_FLAVOR=sideload` during prebuild to include direct SMS and Accessibility Service. A native build is required for the Android Control Bridge. The workspace build command exports JavaScript bundles for Android, iOS, and web.

## Pod endpoints

- `POST /api/rpc` uses the protocol's `RpcRequest` and `RpcResponse`.
- `GET /ws` upgrades to the protocol's `HelmClientFrame` / `HelmServerFrame` stream. The native client authenticates the upgrade with a bearer header. Web can refresh over RPC when the stream is unavailable.
- `POST /api/events/android` accepts a single `AndroidControlEvent`. The native event outbox adds an idempotency key and requests owner-only ingress.
- `GET /api/events/android/commands` is the foreground command pickup route. It expects one `AndroidCommand` or HTTP 204. The pod must enforce owner authorization for device routes. The device also confirms inline replies, SMS sends, and intent launches before executing them.

The workspace uses HTTPS for public origins and accepts HTTP on private IPv4 LAN or Tailscale addresses. The quick-add offline queue and read cache last for the current app session. Voice bursts are limited to 15 seconds and travel as audio attachments on `threads.send`.
