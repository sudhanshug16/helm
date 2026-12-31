# Helm Mobile

From the monorepo root, run `bun install` followed by `bun run --filter @helm/mobile dev`. Pair a Helm pod from the Device tab to load your board and chat.

Build the native Android app with `bun run expo prebuild --platform android` followed by `bun run android` from this directory. The build includes direct SMS and Accessibility Service. A native build is required for the Android Control Bridge. The workspace build command exports JavaScript bundles for Android, iOS, and web.

## Pod endpoints

- `POST /api/rpc` uses the protocol's `RpcRequest` and `RpcResponse`.
- `GET /ws` upgrades to the protocol's `HelmClientFrame` / `HelmServerFrame` stream. The native client authenticates the upgrade with a bearer header. Web can refresh over RPC when the stream is unavailable.
- `POST /api/events/android` accepts a single `AndroidControlEvent`. The native event outbox adds an idempotency key and requests owner-only ingress.
- `GET /api/events/android/commands` is the foreground command pickup route. It expects one `AndroidCommand` or HTTP 204. The pod must enforce owner authorization for device routes. The device also confirms inline replies, SMS sends, and intent launches before executing them.

The workspace uses HTTPS for public origins and accepts HTTP on private IPv4 LAN or Tailscale addresses. The quick-add task queue lasts for the current app session. Voice recordings are transcribed through `dictation.transcribe`.

## Chats on the phone

- `src/lib/chat-store.ts` keeps threads, messages, each thread's last run and unsent messages in SQLite (`expo-sqlite`; a browser keeps nothing). Messages leave the phone after 60 days.
- `src/lib/chat-sync.ts` asks `threads.changes` for what is new on every connect and return to the app. Its cursor counts op log entries per pod, so it survives restarts and works on every pod of the mesh. It does not move while the pod lacks something the phone has, for at most a day: the machine that made the change may be gone. Then it downloads the messages of unread and recent chats.
- `src/lib/outbox.ts` sends chat messages, and keeps them on disk until a pod has them. A message keeps its id on every attempt, and one that a pod may already have is not sent to another pod unless the owner says so.
- `src/lib/pod-choice.ts` picks the pod that stands in while the chosen one is unreachable: the one with the newest data. `PodClient` goes back when the chosen pod has everything the phone has, live events included, or has answered for two minutes.
- `src/lib/device-files.ts` picks, uploads and saves files. An upload never replaces a file: the pod refuses a name that exists, and the phone tries the next one. On Android the owner picks the folder for saved files once.
