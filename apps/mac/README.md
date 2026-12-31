# Helm's Mac app, without Electron

The menu bar item, the setup window, dictation, Ask Helm, the clip recorder, search, updates, and the bundled helmd. Helm's
interface isn't here: it is web pages that helmd serves inside the Ardia browser ([docs/ardia](../../docs/ardia/README.md)).

Written in [Blood](https://blood-lang.org) 0.0.28 (`package.blood` holds that version; `~/.blood/bin/blood`), with a thin
Objective-C layer for what only Apple's frameworks offer.

```
scripts/build.sh                 a test build: build/Helm Test.app (--release --dmg: what a release has)
bun scripts/try.ts [part]        runs it for real, with its own helmd, folders and port
blood check && blood test        in this folder
bun test apps/mac                the list of calls against the protocol's
```

Without helmd and the web folder the bundle is 1.7 MB: 0.8 MB program, 0.6 MB icon, the rest Ardia's plugin. At rest it has
14 MB of memory (`footprint`) and used no measurable processor time in half a minute.

## How it is built

```
main thread     AppKit, in Objective-C (native/)
core            Blood. Owns all state. Hears one message after the other and never waits
engine          Blood. The only one that starts, watches and stops helmd (src/engine.blood)
link            Blood. The WebSocket to helmd (src/link.blood)
3 slow threads  Blood. Requests, big files, programs that have to end
```

Everything the core hears comes through one queue, in one order: a press in the menu, a key, helmd's news, the result of slow
work. So no module needs a lock, and an open menu or dialog stops nobody.

### Who does what

Tried on macOS 27 with small programs or this app. Blood does all of it itself: child processes (pipes, files, signals), HTTP
and WebSocket to this computer, JSON, timers. Objective-C has:

- **The main thread and everything of AppKit's.** AppKit wants the main thread and never gives it back.
- **The core's queue** (`HelmPost`, `helm_next`). Objective-C can call an exported Blood function directly, from any thread, but
  such a function can't hold state: Blood has no globals. A queue the core reads needs none, and keeps everything in one order.
- **One Helm at a time, and making private files.** `std.sys.Fs` takes no file mode; only raw libc does, and that is C anyway.

What Blood wants to be written in a certain way:

- A `State` with `priv` fields can only be made in its own file, so each has `State.new()`.
- A layer that keeps something (`http.ClientFetch`) can't come into a thread from outside: `with_http_…` in `src/main.blood`.
- A trap (an index too large, an overflow, a failed `assert`) ends the whole app, from any
  thread. Check what comes from outside first. helmd goes on, and the next start uses it without owning it.

## A module

One file in `src/`, and one in `native/` if it needs Apple's frameworks. **Both are there already and wired in: work only in
your own two files.** Everything shared is in `src/app.blood`, `services.blood` and `modules.blood`; change those only for
what every module needs, in a commit of its own.

| In your file | What it is |
| --- | --- |
| `struct State`, `State.new()` | What the module remembers. The core has it as `app.<module>`. Others may read its `pub` fields, only you write them |
| `fn hear(mut app, msg)` | Something happened: `msg.kind`, `msg.data`. Messages to `*` reach everybody |
| `fn work(config, job)` | Slow things, on another thread. No `app` here. The text it gives comes back to `hear` under the same kind |
| `fn call(mut app, call)` | A call from one of Helm's pages. Key, limit and list were checked before; what is in `call.params` you check |
| `fn menu(app)` | Your lines in the menu bar item. A press comes back as the kind `menu`, with the line's `id` as data |

`hear` can't use HTTP: the compiler refuses it, as the core must not wait. What a module does with the app:

| Call | Does |
| --- | --- |
| `app.tell(to, kind, data)` | Tells a module something. It hears it right after this message |
| `app.after(ms, to, kind, data)`, `app.cancel(to, kind)` | The same later, and not after all |
| `app.work(to, kind, data)` | Starts slow work |
| `app.menu_changed()` | Your lines are read again |
| `app.hold(who)`, `app.release(who)` | The app doesn't end while something has to be saved. Hold when you hear `ending`; 25 seconds at most |
| `helm.link.answer(mut app, id, json)`, `.refuse(mut app, id, why)` | Answers a call for which `call` gave `.Later` |
| `helm.notices.show(mut app, Notice { … })` | A notification. A click on it leads to its place |
| `helm.updates.under_way(app)` | An update is going in and a restart follows: no recording may begin |
| `helm.ardia.open(…)`, `open_chat`, `open_page` | Brings something up in Ardia, in the tab that has it |
| `helm.helmd.rpc(config, method, params, ms)` | One of helmd's calls. Only in `work` |
| `helm.log.info/warn/error(config, area, msg, json)` | The app's log. Never a key, a token, spoken or written words, or a whole address |

### What everybody hears

| Kind | Data | When |
| --- | --- | --- |
| `started` | empty, `quiet` (at login, after an update) or `link` (an address follows) | AppKit runs. Once |
| `reopened` | | Opened again from Finder or Spotlight |
| `engine` | read it with `helm.engine.read` | helmd is there, or isn't, and why |
| `link` | `up`, `down` | helmd let the app in |
| `browser` | `yes`, `no` | Helm's plugin runs in Ardia |
| `ending` | | The app is about to end |

`engine` also takes `again` (Try Again) and `restart` (Restart Engine); `setup` takes `show`; `quit` takes `quit` and `restart`.

### A module's native part

- C functions named `helm_<module>_…`, declared in your Blood file as a `shareable extern service` of your own. It goes
  into `Natives` in `services.blood`, too. Text is `(const uint8_t *, size_t)`, in Blood `[u8]`. More than three values go as
  one JSON object.
- They are called from the core's thread. Whatever touches AppKit goes through `HelmMain`.
- Results come back with `HelmPost(module, kind, data)`, from any thread.
- No rules in Objective-C. It shows, captures and asks; what is shown and when is decided in Blood, where it can be tested.
- Network: `NSURLSession` for anything beyond this computer. Blood's own TLS isn't audited and `tls.Disabled` is what the app has.

## Test builds

Every build without `--release` is "Helm Test", `dev.helm.mac.test`: port 4342, folders in `$TMPDIR`, no `helm://`, no Open at
Login. It refuses to start with the real port or folders. Its helmd has `HOME` in the same place, no Tailscale and no crash
reports. `HELM_DATA_DIR`, `HELM_APP_DIR` and `HELM_LOCAL_PORT` choose others.

`HELM_ARDIA_APP` is another app's id or path instead of Ardia's, so that a test leaves the real one alone.

It writes what the menu shows to `menu.json` in its folder, and can be told things as if somebody pressed them:
`build/tell "build/Helm Test.app" quit menu quit` (`scripts/tell.m`, made by `try.ts`; the released app doesn't listen). So a
test needs no Accessibility. `try.ts` takes a free port and new folders, so several checkouts can be tried at once. Its
`pretend` runs the app with a small script as helmd, for what the real one doesn't do on demand.

## What Electron's app does, and who owes it

`done` is in this folder. Everything else is still only in `apps/desktop/electron`, and stays there until the whole list is done.

### engine: helmd (`sidecar.ts`, `engine.ts`): done

- Starts the bundled `helmd` with `HELM_PORT`, `HELM_HOST=auto`, `HELM_WEB_DIR` and a PATH with the person's own tool folders.
- One that answers already is used, never doubled, and never stopped when the app ends.
- A port taken by another program, or by something that doesn't answer: nothing is started, the menu says so, and the port is
  taken as soon as it is free. Who has it comes from `lsof`, and `ps` for cut names.
- Ended by itself: started again after 2, 4, 8 … 60 seconds. More than 3 starts within a minute count as "keeps stopping".
- Up, but without `/app/` (a helmd from elsewhere or of another version) or not letting the app in within 20 seconds: "Another
  Helm is running".
- A helmd that is silent for a moment isn't broken: the third time in a row counts. A lost link makes it look at once.
- Restart Engine stops whatever helmd has the port, also a hung one it didn't start; first kindly, after 2.5 seconds for good.
  It never stops a program that isn't helmd, or that it can't name.
- helmd writes to `logs/helmd-desktop.log` in its folder, emptied over 5 MB. Its last errors go to the app's log when it dies.
- Left out on purpose: looking for `helmd` in `~/.local/bin` and PATH. That was for running from a checkout.

### link: the app link (`app-link.ts`, `page-calls.ts`): done

- Dials `/ws/desktop` with helmd's owner token, again after 1, 2, 4 … 15 seconds, and at once when helmd has come up. Tells
  whether the plugin is there.
- Refuses a call without the right key, one that isn't on the list, and more than 40 in 10 seconds. Logs names only.
- `show_chat`, `show_page`, `show_tab`, with 1.5 seconds to answer.
- `app.status` is answered. The other calls answer "This version of the Helm app can't do that yet." until their module is there.

### ardia: bringing up Ardia (`main.ts`): done, not tried with a real Ardia

- Open Ardia. A chat in its own tab through the plugin, else its address. Waits up to 20 seconds after the start for helmd and
  the plugin. When Ardia is missing or helmd is down, setup comes up and the address is kept in `app.ardia.wanted`.

### quit (`quit-check.ts`, `main.ts`): done

- Asks before Quit when the app's own helmd works in chats of this computer; handed-on work counts for the chat it came from.
  Not asked at a logout or an update. It looks for 3 seconds at most. Everyone who holds the app is waited for, then helmd is stopped.
- Restart, for a key that works only after one (`tell quit restart`): opens the app again with `--helm-quiet`.

### tray (`ardia-tray.ts`): done, with the lines of the modules that exist; Open at Login not tried

- Record a Clip… and Set Up… are there, but do nothing until `clips` and `setup` are built.

- The order of all lines, the status line, the title beside the picture and its tooltip, Open at Login. An open menu stays.

### setup: the setup window (`setup.ts`, `ardia-setup.ts`, `src/lib/setup-state.ts`, `SetupWindow`)

- 440 × 420, ticks by itself every 1.5 seconds; a Dock icon only while it is open; closes 0.9 seconds after all is done.
- Steps Install Ardia, Add Helm, Turn Helm on, permissions (can be skipped); problems instead of steps, with one button.
- Finds Ardia and whether it runs. "Off" is said only when Ardia runs and the plugin was quiet for 40 seconds.
- Puts `ardia-plugin` into Ardia's config folder whole, writes `helm.json` (address and key, 0600) and `ardia.json`; keeps it
  current after an update; leaves a changed or removed copy alone; sets a foreign copy aside, never deletes it; notices another Helm.
- Makes the 256-bit key, a new one each time Helm is added.
- When the app is opened: Ardia if all is there, else this window; nothing at login, after an update, or when a link follows.
  Comes up when helmd fails later, once per failure. Afterwards opens what was wanted, or a new chat.
- Sets Open at Login once, when setup is done. Sets `app.setup.done` and `ardia_found`, which `tray` and `link` read.

### permissions (`permissions-manager.ts`)

- State of microphone, camera, screen, accessibility and notifications; asking for each; the way to its place in System Settings.
- One prompt at a time. `permissions.get`, `.request`, `.openSettings`.

### hotkeys (`modifier-hotkey.ts`, `scripts/helm-modifier-key.swift`, the `globalShortcut` parts)

- Combinations through Carbon's `RegisterEventHotKey`; a lone modifier (Right Option) as tap and hold through an event tap; Escape
  only while something is up that it closes.
- Says on, permission, restart, failed or unusable; tries again when a permission arrives, restarts a tap that ended, 5 times.
- `hotkeys.pause`: all rest while a page records a new one, 8 seconds at most.
- Two of Helm's own keys can't be the same. A key without a modifier is refused.
- The event tap can live in the app itself now. The helper process was needed because Electron couldn't.

### dictation (`dictation.ts`, `dictation-hud-html.ts`, `src/lib/dictation-recorder.ts`, `mic-profiles.ts`, `dictation-audio.ts`)

- Tap toggles, hold talks. Escape cancels. Says at once when helmd isn't there. Keeps the display awake.
- The pill: over full-screen apps, never takes the keyboard, dragged and remembered per display, level bars, time, notes, the
  microphone list; gone 1.4 seconds after done, 3.2 after an error. Hidden from no screenshot, unlike the clip controls.
- Sound goes to `~/.helm/dictation/recordings` every 2 seconds, so a crash loses nothing. Keeps 30 finished ones.
- Stops 380 ms after the key (80 when it was quiet already). Pieces are sent at pauses, for cloud engines, and polished at the end.
- Microphone: the one remembered for the devices connected now, or a named one; one picked in the pill counts for now; unplugged
  while recording, the next one goes on in the same recording.
- Puts the text into the app in front with ⌘V and gives the clipboard back; copies only, and says so, without Accessibility.
- The menu's line for a key that doesn't work. `dictation.*`, `recordings.*`, `microphone.*`.

### point: Ask Helm (`screen-point.ts`, `screen-point-helper.ts`, `screen-point-html.ts`, `src/lib/point-ask.ts`, `point-context.ts`)

- ⌘J opens the composer at once, over any app, without coming to the front. What was in front is read behind it: app, window,
  text, address, a picture of 1600 pixels at most. `×` drops it. Not read when a page opened it (`pointAsk.start`).
- Point at screen: an overlay that marks what is under the pointer through Accessibility, or a dragged rectangle.
- Sends the question with its context and picture as a message to helmd, once even when tried again; shows the answer as it comes;
  the chat then goes on in Ardia. Agent choice, dictation into the composer, copy, links in the browser.
- Not in any screenshot. Follows light and dark. Keeps 40 pictures. `pointAsk.get`, `.set`, `.start`.

### clips (`clips.ts`, `clip-panel.ts`, `clip-hud-html.ts`, `clip-camera-bubble.ts`, `multipart-upload.ts`, `src/lib/clip-recorder.ts`)

- The panel: screen or window with pictures, camera, microphone, computer sound, countdown, title, transcript, Hub. Remembers all
  but screen and title. For half a second after it appears a press does nothing.
- ⇧⌘2 opens it, or stops the recording. Pill with time, Pause, Restart, Discard, Stop; menu lines and title; the display stays awake.
- Camera bubble while recording, and in the picture once. The app's own windows are never recorded or offered.
- Every 2 seconds to disk. Quit saves first (`app.hold`). A closed window, Stop Sharing or a full disk ends and saves.
- Sends to `/api/clips/upload` with an id of its own, so twice makes one; then transcript and Hub; what is left over is sent when
  helmd is back, and every 5 minutes. The menu counts what isn't sent and opens its folder.
- Clips today are WebM (VP8 or VP9 with Opus) and helmd, the pages and the export expect that. Apple's encoder makes MP4: **what
  helmd takes has to be settled first.**
- `clips.export`: reads the clip from helmd by id, asks where in its own dialog, copies the WebM or runs ffmpeg for MP4 and trims.
- `recorder.open` only shows the panel.

### search (`search-panel.ts`, `src/lib/search-*.ts`)

- The panel over the upper part of Ardia's window, without Helm coming to the front; Esc, ⌘P or a click elsewhere closes it.
- Too late after 1.4 seconds: then the browser prints. Tabs and bookmarks are forgotten when it closes, and never logged.
- Helm's lists, helmd's search as one types, and going to a tab, page, project, chat or action. `search.open`, `search.more`.
- It is a React page today (`src/search.tsx`). A `WKWebView` in a panel could show the same page.

### feed: what helmd tells everyone (`src/background.ts`, `src/lib/attention.ts`, `store/useHelmStore.ts`)

- helmd's event stream with the last number seen, so nothing is missed. Others use it: `notices`, `updates`, `dictation`, `point`.
- Chats that wait and chats with something new, each once, 8 in the menu, then Show All Chats; Mark All as Read leaves the
  waiting ones. A new one counts after 1.5 seconds, in case it is being read.

### notices (`notices.ts`, `src/lib/app-notices.ts`)

- System notifications that lead to their place. One per chat, replaced by a newer one, taken away once read here or elsewhere.
- None for a reply that is being read while Ardia is in front. A failed run is always said.

### updates (`updater.ts`, `src/lib/desktop-updates.ts`): done, but the event stream still has to be joined

- `src/updates.blood` decides, `src/install.blood` does the slow part, `src/lock.blood` is the lock shared with helmd's updater.
- The one line in the menu: check, checking, update to, updating. What a check found comes as a notification. An answer of
  helmd's that didn't reach GitHub counts as "could not look"; Electron's app then said "is the newest version".
- What is new comes from helmd (`system.update_status`): when the link comes up, and every hour. The press on the line starts the
  update by itself; Electron's app sent it around through helmd.
- Downloads the disk image from Helm's GitHub releases only, through `NSURLSession`, and goes on where a broken connection
  stopped. Checks `SHA256SUMS.txt`, then the signature, swaps the app while holding the lock, puts the old one back if that fails,
  and starts again quietly. Falls back to `gh` for a private repository.
- As before, any whole signature will do, also an ad hoc one. An app without any is refused now: it couldn't run anyway.
- Waits for a recording. Quit during the swap waits for it, and then Helm starts again. Only for `/Applications/Helm.app`.
- **For `feed`:** end the address of `/ws/events` with `helm.updates.registration(config, pod)`, and tell `updates` the event
  `system.update.client_command` as `command` (its `command` as JSON) and `system.update.status` as `status` (its `status`).
  Without that, "Update entire network" and automatic updates don't reach this app.
- Left out: progress in percent, which only the hidden page got; locks from before they had owners.
- A test build updates itself only from `HELM_UPDATE_FROM`, a pretended GitHub on this computer (`try.ts update`).
- Whoever updates from the Electron app gets this one through the Electron app's updater: the bundle's name, id and place must stay.

### report (`sentry.ts`, `telemetry.ts`, `diagnostics.ts`, `process-memory.ts`): done

- Crash reports with a switch that counts at once (`telemetry.json`); the same choice for helmd through `helmd_env`. Where they
  go comes from the build (`HELM_SENTRY_DSN`, `HELM_BACKEND_SENTRY_DSN` for `build.sh`) or the environment.
- No Sentry in the app. A trap's last words are in `logs/errors.log`, and macOS writes a report of any other crash; the next
  start looks for both after ten seconds and sends an envelope of its own. So a crash is told at the next start, and only
  crashes are: no hangs, no errors that were caught. Addresses without names in them need the symbols of that build.
- `src/clean.blood` cleans every log line, and diagnostics once more, by the rules of `redactDiagText`.
- `diagnostics.get`: versions, memory, the last 300 log lines, and permissions once `permissions.work` answers `status`. `logs.open`.

### Releases (`.github/workflows/release.yml`, job `mac-app`)

- Builds, signs, notarizes and checks this app with every release, as the artifact `mac-app-darwin-arm64` of that run. It isn't
  published, and nobody gets it by an update. For the switch: put its disk image in the place of the one of `release-desktop`.

### cli: the `helm` command (`cli-install.ts`)

- Links `helm` and `helmd` into `~/.local/bin`, and `/usr/local/bin` when that can be written, at each start of a released build.
  Never over somebody else's file. `cli.install` may ask for an administrator. `cli.status`.

### links (`deep-links.ts`, `default-browser.ts`, `web-app-routing.ts`, `page-calls.ts`)

- `helm://chat/…` to its chat or App; `http(s)` to Ardia while Helm is the default browser, never with a password in it;
  `slack://` as the web address. AppKit's `open` arrives here as the kind `open`.
- `cloudFolder.open`: the folder helmd names; one that looks like a file or an app is only shown. `browserSettings.open`.

### Gone with Electron

The hidden page, its origin rewriting and crash restarts; `helm-mac-panel.mm` (a real `NSPanel` doesn't activate the app);
the helper processes; IPC channels; preload scripts; writing `pods.json` back (`pods.ts`), which helmd keeps current itself.

**Kept in that page's storage, and lost with it unless somebody carries it over:** remembered and named microphones (their ids are
Chromium's own and mean nothing outside it), Ask Helm's key and choices, and the recorder's last choices.
The owner has to be told before the switch.
