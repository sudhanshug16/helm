# Helm in Ardia

Helm's interface is the [Ardia](https://ardia.dev) browser: chats, Work (its task board) and every other page of Helm's are
tabs in it, brought there by a manifest 3 plugin. No fork of Ardia.

- [helm-app.md](helm-app.md): what the Helm app still does, where things of the old window went, recording a clip
- [feel.md](feel.md): the address, asking from a New Tab, keyboard, notifications, speed, bookmarks
- [app-link.md](app-link.md): how a page controls the Helm app
- [agents-bridge.md](agents-bridge.md): agents in Ardia's tabs, and Connect Slack

## How it works

- The plugin is `apps/desktop/ardia-plugin`. The Helm app installs that folder into Ardia as it is, so nothing but
  `plugin.json`, `NOTICE` and `src/` may lie in it. helmd uses the page scripts in its `src/shared`, too.
- Every open chat is an ordinary Ardia tab on `<helmd>/app/`, so order, dragging, closing, search and ⌘1-9 are Ardia's own.
- The plugin keeps a live link to helmd. It adds a sleeping tab for a chat that is new, running, waiting or unread, and
  draws one mark at the end of its row: a thin turning ring is running, an amber disc with an exclamation mark waiting, a
  blue dot unread. See "Marks in the sidebar" in [feel.md](feel.md).
- It reads helmd's address from `helm.json` in Ardia's config folder, which the app writes. Without it the plugin does nothing.
- `src/icon-data.ts` is made from Helm's own icon table: `bun run --cwd apps/desktop build:ardia-icons`.

**Use Helm's Look** gives a narrow sidebar with three bookmarks per row, then tabs and chats. **Restore My Look** brings the
person's own settings and colours back. Helm paints a neutral face on the selected bookmark in a single window; folders,
splits, several windows and minimalism mode keep Ardia's own.

**At the foot of the sidebar** Helm's mark opens its settings, and the folder beside it opens Helm's folder in the system's file
manager, made if it isn't there. The folder shows only while the Helm app is connected.

**Settings** start in Helm: the entry "Browser" there opens Ardia's own, by way of the Helm app, so it shows only while the app is
connected. A page can't open them, and for a plugin `ardia://settings` is Chromium's page. At the end of General in Ardia's settings a
line "Helm" leads back, while helmd runs. On a Mac the browser window then comes in front of Ardia's settings; on Linux Ardia keeps
those on top.

## What Ardia's plugins cannot do (0.2.53)

- **Rename a tab or change its icon.** A chat renamed while its tab sleeps is drawn by the plugin until it is opened.
- **Remove the toolbar for one tab.** What it shows can be replaced; its height cannot.
- **Lock the sidebar.** Shortcuts can be blocked. From the menu it hides for a moment, then the plugin shows it again.
- **Refuse an unpin.** The plugin puts the bookmark back afterwards.
- **On Linux, pass Ardia's Light / Dark setting to pages.** The plugin tells Helm's pages itself; other sites stay light.
- `run newTab` from a plugin does nothing and reports nothing. `open("ardia://newtab")` works.

## Tests

`apps/desktop/ardia-tests/*.test.ts` need nothing special and are part of `bun run check`. `silent.test.ts` also runs a part of
Ardia's own script when `HELM_ARDIA_SOURCE` names a checkout of Ardia's source.

The rest drives a real Ardia, a real Helm app and a real helmd on a private virtual display (Linux only), with throwaway
folders. It never touches the Helm you use or a browser profile of yours. CI doesn't run it.

```sh
cd apps/desktop/ardia-tests
tools/app-scratch build      # first: Helm's interface and the app
run/all                      # chats as tabs, keys and the look
run/feel                     # real mouse and keyboard: address, gear, asking from a New Tab
run/browse                   # Browse / Chat: one tab between the New Tab and an empty chat
run/newchat                  # New Chat while Helm isn't running yet
run/rows                     # the marks in the sidebar: their room, the title before them, names, drags, menu
run/select                   # selecting and Cite in a long, busy chat
run/places                   # going between chats, Work, apps, history and settings
run/keep; run/keep ways      # bookmarks unpinned by accident
run/tidy                     # Ardia closing unused chats, and private windows
run/silent                   # notifications without the system's sound, as the desktop gets them
run/slack                    # Connect Slack, against a stand-in
run/agents-live              # agents' tools in Ardia's tabs
run/setup; run/app           # the Helm app: a new person's setup, then settings, Ask Helm and links
run/search                   # Ctrl+P with a real keyboard: from a chat, a page and the New Tab, choosing, and Print
run/clips record; run/clips recover
```

`SLOT=1` to `SLOT=9` before a command is a separate set with its own ports and folders, so several can run at once.

To look around by hand:

```sh
tools/helmd-scratch start          # made-up chats on 127.0.0.1:47242
tools/ardia-scratch start          # Ardia with the plugin on
tools/ardia-scratch shot out.png   # a picture of its screen
tools/ardia-ctl run '{"command":"helm.look"}'
```

What it needs. A launcher that misses something says what and stops:

- Ardia's Linux release, unpacked in `~/.cache/helm-ardia/app` (`HELM_ARDIA_CACHE` names another folder, `HELM_ARDIA_BIN` the program)
- Xvfb (or `XVFB`), and Mesa's software Vulkan driver, lavapipe; Openbox, when unpacked in `wm/pkg` of the cache folder
- node, python3 with dbus and gi, dbus-run-session, curl, openssl; ffmpeg for clips and pictures

Tried on Linux. What only a Mac can show is listed in the documents where it matters.

Notes on the limits of the platforms this builds on are kept outside this repository.
