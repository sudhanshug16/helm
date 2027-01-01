# How a page in Ardia controls the Helm app

Ardia is the interface. The Helm app has no window: it runs helmd, updates itself, and does
what a web page cannot. This is how the two talk.

## The path

```
Settings page in Ardia  --desktop.call-->  helmd  --/ws/desktop-->  Helm app (main process)
                                                                       |- permissions, CLI, logs
                                                                       '- hidden Helm page: dictation, Ask Helm
Ask Helm (Cmd+J) makes a chat  --app-->  helmd  --desktop.show event-->  plugin opens the chat's tab
                                                                         app brings Ardia to the front
```

- **The app dials helmd,** on this computer only, and signs in with helmd's own token. One app at a time; the newest wins.
- **helmd only relays** a fixed list of calls. It stores nothing and does nothing itself.
- **The hidden page (Linux).** On Linux (Electron), Dictation and Ask Helm live in a page of the app that is never shown; on macOS, the native Blood app (`apps/mac`) handles them directly.

## What a page may ask for

| Call | Does |
| --- | --- |
| `app.status` | Version, platform and what the app can do here |
| `permissions.get`, `.request`, `.openSettings` | Read macOS permissions, show macOS's own prompt, open its settings pane |
| `dictation.sync`, `.hotkey` | Re-read the saved dictation settings and register the hotkey; say whether it works |
| `hotkeys.pause` | Rest the hotkeys while the page records a new one. Ends by itself |
| `recordings.list`, `.retry`, `.delete` | Dictations that could not be transcribed: time, length and reason, never sound or words |
| `microphone.get`, `.set`, `.name`, `.forget` | Which microphone dictation prefers. Only names; nothing listens |
| `pointAsk.get`, `.set`, `.start` | Ask Helm's hotkey, and open its composer, empty: the screen is read only when the person used the hotkey or menu |
| `recorder.open` | Opens the app's recorder panel. It records nothing: see below |
| `clips.export` | Saves one clip as MP4 or WebM. The page names the clip, the kind of file and the trim; the app asks where, in its own dialog, and reads the clip from its own helmd |
| `cli.status`, `.install` | The `helm` command |
| `telemetry.get`, `.set`, `diagnostics.get` | Crash reporting, and the report a person copies |
| `logs.open`, `cloudFolder.open` | Show the log folder, or Helm's Cloud folder |
| `browserSettings.open` | Opens Ardia's own settings window: always `ardia://settings` |
| `chat.onScreen` | The chat this page shows waits for the person, or no longer does. It only spares a notification |
| `search.open`, `.more` | From the plugin: opens or closes the search panel, and gives it the browser's tabs and bookmarks. The answer says only whether it is open ([helm-app.md](helm-app.md#search-p)) |

The list is `DESKTOP_CALLS` in `packages/protocol/src/desktop-link.ts`.

Dictation settings themselves are saved in helmd. The page saves them there and then calls `dictation.sync`.

## What is never on the list

Starting or stopping dictation, taking a screenshot, recording a clip, reading a recording, typing into another app,
reading the clipboard, Slack sessions, opening an address or file the page names, and installing an update from an
address the page names. These start only from the app itself: a hotkey, its menu, or its own windows.

`recorder.open` is on the list because it keeps this rule. The panel is a window of the app's own, and only a press on
Record inside it starts a recording: no call takes what to record, presses that button or answers for the person. The page
could still put the panel under the pointer just as it asks for a click, so for half a second after the panel appears or is
brought forward a press does nothing, and no button in it has the keyboard at first. Stopping, discarding and reading a
recording are not calls either.

**So the worst a hostile caller can do is change a setting the person can see, or open an empty composer, the search
panel, the recorder panel or a save dialog.** It cannot start the microphone or a screen capture. This matters on a Mac: a program without microphone permission must not be
able to borrow Helm's.

## Who may call

A call needs all three:

1. **helmd's usual owner check.**
2. **The page's address is exactly helmd's own.** A dev server on another port is refused.
3. **The app key.** 256 random bits the Helm app makes when it is added to Ardia. It is kept in a file
   only this user can read. The plugin hands it to pages under `/app/` on Helm's own address, through
   Ardia's private bridge. The app checks it, not helmd. Removing Helm from Ardia, or adding it again, makes a new one.

Adding Helm to Ardia in the app is the person's consent. There is no second prompt.

The app refuses hotkeys without a modifier, limits how often it is called, and logs the name of each call, never
its key or contents. A pod on another computer never gets this link: the app only dials its own helmd.

## Cmd+J

1. The hotkey opens the app's composer over whatever is on screen.
2. The first question makes the chat. The app then closes its composer and asks helmd to show that chat.
3. helmd tells the plugin. The plugin activates the chat's tab, making it if needed, and answers.
4. The app brings Ardia to the front. With no answer in 1.5 seconds (Ardia closed, plugin off) it opens the chat's
   address in Ardia instead.

## Notifications

The app sends Helm's notifications, as a plugin's own can't be clicked (Ardia 0.2.53).

- **Each one knows its place.** The hidden page names a kind and an id, such as a chat, a clip or a settings page, never an
  address. A click goes there: a chat to its tab as under Cmd+J, in the last Ardia window with a sidebar. One without a place
  brings Ardia to the front.
- **One per chat.** A newer one replaces the older. Reading the chat, here or on another device, takes it away; so does closing
  the tab of an unread chat, which reads it.
- **None for a reply that is being read.** A chat on screen marks its reply as read at once, so the hidden page waits 1.5 seconds.
  On a Mac Ardia must also be the app in front. A failed run is always said.
- **When an agent waits for the person:** "Waiting for you · " and the chat's name, never what is asked for. The sidebar's mark, the
  menu, its number and this all follow one rule (`questions` in `src/lib/attention.ts`, `waitingChats` in the plugin), and work
  that a chat handed out asks in that chat. Said once for each question, also over a restart, one per chat, and gone once it is
  answered anywhere. A question without a chat leads to Settings › Secrets. What is still open when Quiet Time ends is said then.
  None when a page has the chat on screen, which it tells with `chat.onScreen`, unless on a Mac another app is in front.
- **Click routing:** On Linux, `apps/mac/native/linux/Notices.c` delivers `org.freedesktop.Notifications` over D-Bus and listens to `ActionInvoked`. On macOS, `UNUserNotificationCenter` (`apps/mac/native/Notices.m`) delivers clicks directly.

`run/app` clicks them for real, for an open, a sleeping and a closed tab.
