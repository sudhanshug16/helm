# Helm without a window of its own

Helm's interface is Ardia. The Helm app has a menu bar item, one small setup window, a recorder panel and nothing else.

![Setup](setup-window.png)


## The menu bar item

- **The number counts chats, and the menu names them,** from one list (`news` in `attention.ts`): first those that wait for an answer,
  then those with something new, the newest first. A chat counts once. Eight at most, then Show All Chats. A press opens the
  chat as a click on its notification does. Mark All as Read leaves the waiting ones.
- **One line about updates,** always there: check, checking, update to, updating. What a check found comes as a notification, as the menu
  is closed by then; a click on that leads to Settings › Updates and installs nothing. A build that can't update itself has no such line.
- **An open menu stays.** Setting a new one closes it on a Mac, so changes wait until it is closed. On Linux Electron doesn't tell that
  it is open, and the desktop changes the lines in place.

## What a person sees

- **Setup window** (440 × 420): Install Ardia, Add Helm to Ardia (done by the app), Turn Helm on, and on a Mac the
  permissions for ⌘J and dictation, which can be skipped. It ticks by itself, closes when all is there, and Ardia opens on
  a new chat. It comes back only when Ardia, the plugin or helmd is missing at a start, or from the menu.
- **Menu bar item**: one status line, Record a Clip…, Open Ardia, Set Up…, Open at Login, Quit.
- **When helmd can't run**: the window says why in plain words, with one button. The app starts a crashed helmd again by
  itself, and notices when a taken port is free again.

Plugins that are off are told apart from an Ardia that is closed: "off" is only said when Ardia runs and the plugin,
once switched on, has been quiet for 40 seconds.

## What still needs a hidden page (Linux)

On macOS, Helm is a native Blood + AppKit app (`apps/mac`) with no Chromium or hidden page. On Linux (Electron), `background.html` is never shown and has no Helm interface. Three things keep it:

1. Recording: the microphone for dictation, and clips. Only this truly needs a page.
2. Ask Helm: it posts the question and streams the answer, through Helm's store.
3. The app's own updates: helmd sends the command to a client that lives in the store.

2 and 3 could move into the main process over the existing link to helmd. Then a page of a few lines would remain for the
microphone. When it crashes it is loaded again; its messages to the person are system notifications.

## Where things went

| Was only in Helm's window | Now |
| --- | --- |
| Starting helmd, its errors, force restart | The app itself, and the setup window |
| Add to Ardia | Done by the app |
| All chats, search, archive | A page: New Tab › All chats |
| New project | A button in All chats |
| Apps, Automations, Clips, Memory | Pages of their own; links on the New Tab page and commands |
| Subagents and T3 threads beside a chat | A button in the chat, when there are any |
| Buttons on notices, such as Undo | In the pages |
| Links from one place to another, `helm://` links | They go to that place's tab |
| Signing in to Slack | Settings › Integrations, from the Slack tab in Ardia ([how](agents-bridge.md#connect-slack)) |
| Failed dictations: list, retry, delete | Settings › Dictation |
| Choosing the microphone, and keeping one under a name such as Home | Settings › Dictation |
| Unread count on the Dock icon | Beside the menu bar item, which lists those chats |
| The Update button | A line in the menu bar item: Check for Updates, or the newer Helm that is there |
| Crash reporting, diagnostics, Cloud folder | Settings |
| Recording a clip, camera bubble | The app's recorder panel ([below](#recording-a-clip)) |
| Trimmed and MP4 export | The clip's page. The app asks where to put the file |
| Clip recordings that were never sent | Sent to Clips by themselves whenever helmd is there. Until then the menu bar item shows them |

## Recording a clip

![Recorder](recorder.png)

A small panel of the app's own, opened by **Record a Clip…** in the menu bar item, by ⇧⌘2, or by **Record** on the Clips
page. It closes when the recording starts. The hidden page records; a pill with the time, Pause, Restart, Discard and Stop
stays on screen, and the menu bar item shows the time and the same buttons. ⇧⌘2 stops it, too. The clip opens in Ardia.

- **No page can start one.** See [app-link.md](app-link.md#what-is-never-on-the-list).
- **Nothing is lost.** Every two seconds go to disk. Quit stops and saves first; an update waits until the recording ends;
  after a crash, or when helmd was away, the clip is sent by itself, with the choices made for it (transcript, Hub). A full
  disk ends the recording at once and says so. When the recorded window closes, or macOS's own Stop Sharing is pressed, the
  recording ends there.
- **Permissions** are asked when they are first needed: the screen by a button in the panel, microphone and camera after
  Record, before anything is captured. A clip without the camera never asks for it.

Compared with the released Helm:

| | Released | Now |
| --- | --- | --- |
| Screen or a window, camera, camera only, microphone, computer sound, countdown, title, transcript, Hub | Yes | The same |
| Choices | Only the Hub choice was kept | All but the screen and the title are kept |
| Length shown | Counted the time it took to save as well | As long as the recording |
| Preview of the camera | In Helm's window, and a bubble | The bubble |
| Trimmed WebM | Began at the last key frame, up to seconds early | Begins at the trim. It takes longer: the video is encoded again |
| Left-over recordings | A list with Save, Export, Delete | Sent by themselves; the menu bar item opens their folder while one is not |
| Recorded window closes while the camera is on | Went on with a frozen picture | Ends and is saved |
| Computer sound that can't be had | Left out without a word | A notice says so |

MP4 and trimmed files still need ffmpeg on the computer.

## Search (⌘P)

⌘P, or Ctrl+P on Linux, opens Helm's search over the browser window in front: chats (archived ones and the words inside them
too), Work's tasks, projects, Apps, automations, clips, memory, Helm's places, commands and settings pages, and Ardia's open
tabs and bookmarks. Each thing shows once, and one that has a tab goes to that tab. With nothing typed it lists where the
person was last. Arrows and Enter choose; Esc, ⌘P again or a click elsewhere close it, and the keyboard is where it was. Web
search and addresses stay with ⌘L.

- **It is a window of the app** (`apps/mac/native/Search.m` on macOS, `apps/mac/native/linux/Search.c` on Linux), made at the start and only hidden. A plugin of Ardia 0.2.53 has no
  text field that can take the keyboard over a web page.
- **The plugin has the key,** registered while it runs: in `plugin.json` a new shortcut would have Ardia ask for approval again.
  Print keeps its place in Ardia's menu, which still shows ⌘P beside it. ⌘P is Print again in private windows, when the app
  isn't there, and when it doesn't answer within 1.5 seconds. On a local file
  that one press does nothing, as no plugin may touch such a page; the next one prints.
- **Tabs and bookmarks** come with the call that opens the panel, and nothing can ask for them. helmd passes them on, the panel
  forgets them when it closes, and no log or file has them. Private tabs, and any tab of a private window, stay in Ardia. A
  choice goes back as an id only.
- **Under X11** a page has the keyboard to itself and no plugin hears a key, so a script in the pages passes Ctrl+P on. A page
  opened in the first seconds after Ardia's start, or one still loading, doesn't have it: there it is Print, or nothing.

## What Ardia does instead

Nothing is built for these. The settings are Ardia's.

| In Helm's old window | In Ardia |
| --- | --- |
| Web Apps, with their badges | Tabs and bookmarks. Settings › Tabs › Badges shows a count when the site writes it in its title, as "(3) Inbox"; off at first, and only while the page is loaded. There are no menu bar icons per site |
| Moving idle chats away | Settings › Tabs › close unused tabs after a time; off at first. A chat with something new, at work or waiting for you comes back by itself and stays unread. Tabs unused for 4 hours sleep either way |
| Tabs from other devices | Settings › General › Sync |
| Split view | Drag a tab to an edge of the page, or its menu › Open in Split View. In a split a chat's row shows no mark |
| Tabs, history, bookmarks, downloads, ad blocking, find, zoom, extensions, site permissions and the rest of a browser | The same, by Ardia |

## What is gone

| Gone | Why, or what it takes |
| --- | --- |
| **Logins of Helm's own browser** | Ardia takes over logins only from a fixed list of browsers, and Helm's was never one of them. A tool of our own would have to unlock and move every cookie, for one time. Sign in once more in Ardia |
| "Share navigation context with Helm" | Ardia's plugin reports no visits. Helm's tool for agents says it has nothing |
| Connecting to a pod on another computer | Pages always use this computer's helmd. Pods can still be paired in Settings › Pods & Mesh |
| Asking about the page beside a chat | Ask Helm (⌘J) over the page, or Let Helm Use This Tab |
| Own shortcuts for Helm's places, C for a new task from anywhere, the jump to the next waiting chat | The places are commands. C works on the Work page |
| A list of projects | A project is found with ⌘P |
| Back and Forward between Helm's places | Each place has its own tab |
| Marks for T3 Code threads in the sidebar (Developer Mode) | They are in All Chats and at the top of the chat |
| Warning at every quit | It asks only when chats would be cut off |
| `slack://` links from other apps | The Slack app opens them. Those inside a chat of Helm's still open in the browser |
| Settings kept in the old window only: Developer Mode, autocorrect, Work's view, chat filters | They start at their defaults |

"Board" is called "Work" wherever a person reads it; addresses, stored data and the protocol keep that name, and typing
"board" still finds it. An old bookmark named "Board" is renamed once, a name of the person's own stays.

## Tested

On Linux with a real Ardia 0.2.53 and a real Electron app: the suites listed in [README.md](README.md#tests).

Not on a Mac, where it is used: no Dock icon, the menu bar item, the title bar and focus of the setup window, the
permission steps, opening at login, whether "Open Ardia" can go straight to its plugins page (it did not on Linux),
finding out whether Ardia runs, recording from a page that was never shown, and restarting after an update. For search: that ⌘P
reaches the plugin before the page and the Print menu, the panel over a full-screen window and on a second display, and that
Ardia stays the app in front. For clips: the permission prompts, recording the
screen with ScreenCaptureKit, computer sound, and the panel, pill and bubble staying out of the picture.
