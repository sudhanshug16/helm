# Helm Chrome Companion

Run `bun run --filter @helm/chrome-extension build` from the monorepo root. In Chrome 120 or later, open `chrome://extensions`, turn on Developer mode, and load this package's `dist` directory as an unpacked extension.

Open the popup and enter your pod URL and the Chrome pairing token issued by helmd. The default endpoint is `ws://127.0.0.1:4242/ws/chrome-ext`. Remote endpoints use `wss://`.

Delegate the current tab or use **New Helm tab** to create one in the managed group. Adding an existing tab to that group manually leaves it ungranted. An agent's takeover request brings the tab into focus and detaches the debugger until you resume from the popup. **Stop All** revokes the session's grants and detaches active debuggers.
