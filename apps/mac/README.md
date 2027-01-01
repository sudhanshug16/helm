# Helm Desktop (macOS, Linux & Windows)

Helm's single desktop app for macOS, Linux, and Windows, written in [Blood](https://blood-lang.org) 0.0.28 (`package.blood` holds that version; `~/.blood/bin/blood`) with a thin native layer per platform: Objective-C/AppKit (`native/`) on macOS, C with GTK4 / `gtk4-layer-shell` / D-Bus / PipeWire (`native/linux/`) on Linux, and C with Win32 / DWM / WASAPI / Windows.Graphics.Capture / Media Foundation / UI Automation (`native/windows/`) on Windows.

It ships with every release as:
- **macOS (Apple silicon, macOS 15+):** `Helm_<version>_aarch64.dmg`
- **Linux (`amd64` & `arm64`):** `Helm_<version>_amd64.AppImage`, `Helm_<version>_amd64.deb`, `Helm_<version>_aarch64.AppImage`, and `Helm_<version>_arm64.deb`
- **Windows (`x64`, Windows 10 2004+ / Windows 11):** `Helm_<version>_x64.exe` (single-file per-user installer) and `Helm_<version>_x64.zip` (portable / self-update archive)

The menu bar / tray item, setup window, dictation, Ask Helm, clip recorder, search, updates, sleep/wake handoff, and bundled `helmd`. Helm's interface isn't here: it is web pages that `helmd` serves inside the Ardia browser ([docs/ardia](../../docs/ardia/README.md)).

```
scripts/build.sh                 macOS test build: build/Helm Test.app (--release --dmg: release)
scripts/build-linux.sh           Linux build (--release --version X --arch amd64|arm64 --appimage --deb)
scripts/build-windows.ps1        Windows build (-Release -Version X -> Helm_<ver>_x64.exe + .zip)
bun scripts/try.ts [part]        runs macOS app for real, with its own helmd, folders and port
bun scripts/try-linux.ts         Linux private D-Bus check (also try-wayland-linux.ts, try-step5-linux.ts, try-handover-linux.ts)
scripts/verify-windows.ps1       Windows end-to-end verification (helmd, installer, Unicode/spaces, UIA, Media Foundation, screenshots)
blood check && blood test        in this folder
bun test apps/mac                the list of calls and settings tabs against protocol & SettingsView
scripts/prepare.sh               macOS helmd and web pages into apps/desktop/resources
scripts/prepare-linux.sh         Linux helmd and web pages into apps/desktop/resources
scripts/install-blood.sh <dir>   the pinned Blood compiler, as CI gets it
```

## Installing and verifying on a real Mac

It needs a Mac with Apple silicon and macOS 15 or newer.

- Install with `install.sh` or drag `Helm.app` from `Helm_<version>_aarch64.dmg` in the
  [latest release](https://github.com/sudhanshug16/helm/releases/latest) into `/Applications`.
- Updating from an older Electron build of Helm (`v0.2.25`) replaces `/Applications/Helm.app` in place with the same bundle id
  (`dev.helm.desktop`) and developer signature: chats, settings, recordings, unsent clips, setup, Open at Login and macOS
  permissions carry over. What does not carry over is listed under "Gone with Electron".

What to look at, as only a person at a real Mac can:

1. It opens without a warning from macOS, and its number is right in the menu. Your chats are in Ardia as before.
2. Settings › Permissions: everything you allowed is still allowed. If not, allow it there and restart Helm.
3. Dictate into another app with your key: tap, then hold. The words land there, and your clipboard is what it was.
4. ⌘J over some app: it knows the app and its text. Point at something, ask, and the answer opens in Ardia.
5. ⌘P in Ardia: type, Return goes to the right tab, and the next letter you type lands there. Once with two windows, once in full screen.
6. ⇧⌘2: record screen, camera and sound for a minute. The clip plays in Ardia, and its Hub link works.
7. Unplug the microphone while dictating, and quit Helm while recording: nothing is lost.
8. An agent's question and a finished reply each come as a notification, and a click leads to that chat.
9. Open an invite link of a Hub: Helm asks in Settings, and joins only when you press Join.
10. Close the lid for a minute, and log out and in: Helm is there again, and only once.
11. With the next release, press Update in the menu (and once in Settings › Updates): Helm updates cleanly in place.

Measured on macOS 27 (Apple silicon) with every module here, before Helm is set up and with no chats:

| | The app alone | helmd and its pages | Together | Electron's, 0.2.20 |
| --- | --- | --- | --- | --- |
| On disk | 3.2 MB: 2.2 program, 0.6 icon, 0.4 Ardia's plugin | 83.4 MB, of which 80 is helmd | 86.6 MB | 351.6 MB |
| Compressed `.dmg` | 1.8 MB | | 39.0 MB | 155.2 MB |
| Memory at rest (`top`) | 23 MB | 42 MB | 65 MB | not measured |
| Processor time in a minute at rest | 0.03 s | 0.16 s | 0.19 s | not measured |

Without a helmd in it the app has 20 MB and takes 0.09 s a minute, as it then looks at the port again and again.

## How it is built

```
main thread     AppKit, in Objective-C (native/)
core            Blood. Owns all state. Hears one message after the other and never waits
engine          Blood. The only one that starts, watches and stops helmd (src/engine.blood)
link            Blood. The WebSocket to helmd by which Helm's pages reach the app (src/socket.blood, src/link.blood)
feed            Blood. The WebSocket with helmd's events (src/socket.blood, src/feed.blood)
3 quick threads Blood. Requests and programs that are over in seconds: Quit's question, settings, the word before the Mac sleeps
5 long threads  Blood. What may take minutes: sound that becomes words, a download
```

Everything the core hears comes through one queue, in one order: a press in the menu, a key, helmd's news, the result of slow
work. So no module needs a lock, and an open menu or dialog stops nobody.

### Who does what

Tried on macOS 27 with small programs or this app. Blood does all of it itself: child processes (pipes, files, signals), HTTP
and WebSocket to this computer, JSON, timers. Objective-C has:

- **The main thread and everything of AppKit's.** AppKit wants the main thread and never gives it back.
- **The core's queue** (`HelmPost`, `helm_next`). Objective-C can call an exported Blood function directly, from any thread, but
  such a function can't hold state: Blood has no globals. A queue the core reads needs none, and keeps everything in one order.
- **One Helm at a time, making private files, and who has a port.** `std.sys.Fs` takes no file mode, and there is no file lock; the
  owner of a port comes from `libproc`.
- **Ending by a signal** (`kill`, helmd's updater): handed to the core as a logout is.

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
| `app.work(to, kind, data)` | Starts work that is over in seconds |
| `app.work_long(to, kind, data)` | Starts work that may take longer. It never holds up the other kind |
| `app.menu_changed()` | Your lines are read again |
| `app.hold(who)`, `app.release(who)` | The app doesn't end while something has to be saved. Hold when you hear `ending`; 25 seconds at most |
| `helm.link.answer(mut app, id, json)`, `.refuse(mut app, id, why)` | Answers a call for which `call` gave `.Later` |
| `helm.notices.show(mut app, Notice { … })` | A notification. A click on it leads to its place |
| `helm.feed.is_chat(app.feed, id)` | Whether a chat is one, and not work that was handed on |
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

- C functions named `helm_<module>_…`, declared in your Blood file as a `shareable extern service Native` of your own, which goes
  into the list `Natives` in `services.blood`. Text is `(const uint8_t *, size_t)`, in Blood `[u8]`. More than three values go as
  one JSON object. Yes and no in JSON are `@YES` and `@NO`: `@(a == b)` is a number, which Blood refuses.
- They are called from the core's thread. Whatever touches AppKit goes through `HelmMain`.
- Results come back with `HelmPost(module, kind, data)`, from any thread.
- No rules in Objective-C. It shows, captures and asks; what is shown and when is decided in Blood, where it can be tested.
- Network: `NSURLSession` for anything beyond this computer. Blood's own TLS isn't audited and `tls.Disabled` is what the app has.

## Test builds

Every build without `--release` is "Helm Test", `dev.helm.mac.test`: port 4342, folders in `$TMPDIR`, no `helm://`, no Open at
Login. It refuses to start with the real port or folders. Its helmd has `HOME` in the same place, no Tailscale and no crash
reports. `HELM_DATA_DIR`, `HELM_APP_DIR` and `HELM_LOCAL_PORT` choose others.

Its setup window stays behind the others and says what it shows in `setup.json`; it shows no notification, and writes the last one
to `notice.json`.

`HELM_ARDIA_APP` is another app's id or path instead of Ardia's, so that a test leaves the real one alone.

It writes what the menu shows to `menu.json` in its folder, and can be told things as if somebody pressed them:
`build/tell "build/Helm Test.app" quit menu quit` (`scripts/tell.m`, made by `try.ts`; the released app doesn't listen). So a
test needs no Accessibility. `try.ts` takes a free port and new folders, so several checkouts can be tried at once. Its
`pretend` runs the app with a small script as helmd, for what the real one doesn't do on demand; `scripts/ardia.m` is a pretended
Ardia that writes down what it is opened with.

`build/tell "build/Helm Test.app" app type <key or letters>` presses keys in the front one of the app's own panels (`escape`, `return`,
`up`, `down`, `cmd-p`). They go to that panel only. The search panel of a test build never takes the keyboard from the person.

`build/tell "build/Helm Test.app" app draw <folder>` has the app draw its own windows into pictures there, without the blur behind them,
so nothing on the screen is read and macOS has nothing to ask. `try.ts looks`, `spoken`, `search`, `events` and `recorder` leave some in `build/pictures`.

Ask Helm's key is ⌃⌥⇧J in a test build, so that ⌘J stays with whoever has it.

## What Electron's app does, and who owes it

**done**: built here and run in the test app or by `blood test`. **not tried**: built, but the part named was never run, mostly because
macOS asks a person for it. Nothing is only in `apps/desktop/electron` any more. It has never run as the released app, with a real
Ardia, or with any of macOS's permissions: that is what the list above is for.

| Behaviour | State | Not tried, or what is owed |
| --- | --- | --- |
| Start, watch, restart and stop the bundled helmd; use one that runs; say why it can't | done | Another person's program on the port |
| The link to helmd, and calls from Helm's pages with key, list and limit | done | |
| One Helm at a time; opening it again, also as a second copy | done | |
| Ask before Quit while chats work; save first; logout | done | A real logout |
| End properly when it is killed by a signal, and the next one waits for that | done | By helmd's updater itself |
| Open Ardia, a chat, a page | done | not tried with a real Ardia, only with a pretended one |
| Menu bar item: status line, order of lines, title, tooltip | done | Looked at through `menu.json`, not by opening it |
| Open at Login | not tried | Only a released build does it |
| Setup window: steps, problems, ticking, closing by itself | done | Clicked by hand, Tab, Return, VoiceOver, the Dock icon |
| Put the plugin into Ardia with its key, keep it current, notice changed or foreign copies | done | not tried with a real Ardia |
| Permissions: read their state | done | |
| Permissions: ask, open System Settings | not tried | |
| `helm` and `helmd` commands | done | `/usr/local/bin`, and asking for an administrator |
| `helm://` and web links, a click on a notification, Cloud folder, Ardia's settings | done | not tried: macOS handing over a link, being the default browser, Finder with the Cloud folder |
| `slack://` links | left out | macOS never gave them to Helm |
| Tell helmd that the Mac sleeps and wakes (new) | done | A real sleep |
| Keys that work everywhere: combinations, conflicts, pausing | done | A key pressed by hand |
| A lone modifier (Right Option), tap and hold | not tried | Needs Accessibility |
| Escape for the dictation, then for the overlay | done | A key pressed by hand |
| Dictation: pill, pieces, retry, recordings kept, silence, engine missing | done | Tried with a sound file. Dragging the pill, full-screen apps, several displays |
| Dictation: listening to a microphone, changing and unplugging it | not tried | Tried with pretended ones only |
| Dictation: paste into the app in front and give the clipboard back | not tried | Needs Accessibility. Copying only is done |
| Dictation with "Raw 16kHz capture" off | left out | It is always raw |
| Ask Helm: the composer, the question as a new chat, errors, no double sending | done | Typing by hand, a full-screen app, a second display |
| Ask Helm: speak the question | done | Tried with a sound file |
| Ask Helm: a dragged rectangle | done | Dragging by hand |
| Ask Helm: text, address and elements of the app in front | not tried | Needs Accessibility |
| Ask Helm: the picture | not tried | Needs Screen Recording. Nor whether its windows stay out of other pictures |
| Ask Helm: the answer in the small window, the choice of an agent | left out | See `point` below |
| Record a clip: panel, pill, camera bubble, pause, restart, discard, a full disk, a crash, Quit | done | Tried with pictures and a tone the app makes itself. Clicking by hand |
| Record a clip: a real screen, window, camera, microphone and computer sound | not tried | Needs Screen Recording and the other permissions |
| ⇧⌘2 | not tried | Only the released app takes it |
| Send clips, send what is left over, also what Electron's app left | done | A real folder of Electron's, a recording that really reaches 2 GB, the Hub |
| Clips are MP4 now, not WebM | done | **Whether Ardia plays them** |
| Export and trim a clip | not tried | The dialog that asks where; only its rules are tested |
| Search panel (⌘P in Ardia): opening, typing, arrows, Return, Escape, tabs, bookmarks, words inside chats | done | not tried with a real Ardia: that ⌘P reaches the plugin, that the keyboard goes back. A second display, a full-screen window, VoiceOver, the mouse |
| The number beside the menu bar item, chats by name, Show All Chats, Mark All as Read | done | Looked at through `menu.json` |
| Notifications: showing one, leading to its place | not tried | A test build writes it to a file |
| Notifications for replies, failed runs and the answers of handed-on work; not for one that is being read or in Quiet Time | done | Tried with a pretended helmd. A reply from a real agent |
| Notifications when an agent waits for the person: once, kept until it is answered, not over a page that shows it | done | The same. A question from a real agent |
| A Hub's join link (`helm://join`), which asks in Helm's settings; being signed out by the Hub is said | done | macOS handing over the link, a real Hub |
| Updates from the menu: find, download, check, swap, restart, put back | done | not tried: GitHub itself, `gh`, a Developer ID, `/Applications`, coming from the Electron app |
| Automatic updates, "Update entire network", "Update" beside this computer | not tried | helmd does these by itself, past this app: see `updates`. Its check of the signature was tried on the released Electron app |
| The same, but done by this app when helmd tells it to | done | Tried with a pretended helmd |
| An update waits for a recording | done | One that helmd puts in itself only waits until what was recorded is saved |
| Crash reports with their switch, diagnostics, a cleaned log | done | A real crash of the app; `logs.open`. Hangs and caught errors are no longer reported |
| Release: build, sign, notarize, verify as `Helm_<version>_aarch64.dmg` | not tried | Runs on GitHub macOS arm64 runner |
| Remembered microphones, Ask Helm's key, the recorder's last choices | **not carried over** | They were in Electron's hidden page storage |
| What the Electron app saved: setup, Open at Login, crash reports off | done | The same folder is used, also for clips that weren't sent. not tried: with a real one |
| macOS 13 and 14 | **not supported** | Requires macOS 15 or newer (`LSMinimumSystemVersion = 15.0`); updaters and `install.sh` check this before replacing an existing app |
| Linux | stays Electron (for now) | Linux Electron stays in `apps/desktop` until the Blood Linux layer is ready |

### engine: helmd (`sidecar.ts`, `engine.ts`): done

- Starts the bundled `helmd` with `HELM_PORT`, `HELM_HOST=auto`, `HELM_WEB_DIR` and a PATH with the person's own tool folders.
- One that answers already is used, never doubled, and never stopped when the app ends.
- A port taken by another program, or by something that doesn't answer: nothing is started, the menu says so, and the port is
  taken as soon as it is free. macOS says who has it, for programs of the same person.
- A program that only says what helmd says is another program, too. helmd's owner token goes out only while every program on the
  port is called `helmd` or was started by this app (`helm.helmd.token`), and without a token nothing else is sent there either:
  no recording, picture, question or sound. It goes by the name: another program of the same person
  that is called `helmd` too would get it. A helmd run from a checkout as `bun …` isn't used. When helmd ends, whoever has the port
  next is looked at anew, also when that one was quicker than the restart.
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
- `show_chat`, `show_page`, `show_tab`, with 1.5 seconds to answer. helmd ends the link over a place that isn't in the right form,
  so such a one is never sent, but opened by its address.

### ardia: bringing up Ardia (`main.ts`): done, not tried with a real Ardia

- Open Ardia. A chat in its own tab through the plugin, else its address. Waits up to 20 seconds after the start for helmd and
  the plugin. When Ardia is missing or helmd is down, setup comes up and the address is kept in `app.ardia.wanted`.

### quit (`quit-check.ts`, `main.ts`): done

- Asks before Quit when the app's own helmd works in chats of this computer; handed-on work counts for the chat it came from.
  Not asked at a logout, an update or a signal. It looks for 4 seconds at most, whatever else is going on. Everyone who holds the app is waited for, then helmd is stopped.
- Restart, for a key that works only after one (`tell quit restart`): opens the app again with `--helm-quiet`.

### tray (`ardia-tray.ts`): done, with the lines of the modules that exist; Open at Login not tried

- The order of all lines, the status line, the title beside the picture and its tooltip, Open at Login. An open menu stays.

### setup: the setup window (`setup.ts`, `ardia-setup.ts`, `src/lib/setup-state.ts`, `SetupWindow`): done

What it says is decided in `src/setup_view.blood`, what happens in `src/setup.blood`, the plugin's files are `src/plugin.blood`.

- 440 × 420, ticks by itself every 1.5 seconds; a Dock icon only while it is open; closes 0.9 seconds after all is done.
- Steps Install Ardia, Add Helm, Turn Helm on, permissions (can be skipped); problems instead of steps, with one button.
- Finds Ardia and whether it runs. "Off" is said only when Ardia runs and the plugin was quiet for 40 seconds.
- Puts `ardia-plugin` into Ardia's config folder whole, writes `helm.json` (address and key, 0600) and `ardia.json`; keeps it
  current after an update; leaves a changed or removed copy alone; sets a foreign copy aside, never deletes it; notices another Helm.
- Makes the 256-bit key, a new one each time Helm is added.
- When the app is opened: Ardia if all is there, else this window; nothing at login, after an update, or when a link follows.
  Comes up when helmd fails later, once per failure. Afterwards opens what was wanted, or a new chat.
- Sets Open at Login once, when setup is done. Sets `app.setup.done` and `ardia_found`, which `tray` and `link` read.
- In a test build Ardia's config folder is `ardia-config` in the app's own folder.
- Not tried: a real Ardia, the Dock icon, Open at Login.

### permissions (`permissions-manager.ts`): done, asking not tried

- State of microphone, camera, screen, accessibility and notifications; asking for each; the way to its place in System Settings.
- For other modules: `helm.permissions.now()`, `.media("camera")`, and `.ask(mut app, "microphone", "dictation", "asked")`, after
  which `dictation` hears `asked`. Never ask macOS another way: this one asks once, however many want to know.
- `permissions.get`, `.request`, `.openSettings`.

### hotkeys (`modifier-hotkey.ts`, `scripts/helm-modifier-key.swift`, the `globalShortcut` parts): done, a lone modifier not tried

- Who wants a key calls `helm.hotkeys.want(mut app, who, shortcut)`, written as Electron's accelerators are, and hears `key`:
  `toggle`, or `start` and `stop` around a lone modifier that is held for 350 ms. `helm.hotkeys.escape(mut app, who, on)` while
  something is up that Escape closes; `who` hears `escape`.
- `hotkey` means that a key began or stopped working: `helm.hotkeys.state_of`. On, permission, restart, failed or unusable; tried
  again when a permission arrives, and up to 5 times when the tap ended.
- `hotkeys.pause`: all rest while a page records a new one, 8 seconds at most.
- Two of Helm's own keys can't be the same. A key that types something is refused without ⌘, ⌃ or ⌥.
- The event tap is in the app itself. The helper process was needed because Electron couldn't. A test build isn't allowed to hear a
  lone modifier, so tap and hold are only tested as logic.

### dictation (`dictation.ts`, `dictation-hud-html.ts`, `src/lib/dictation-recorder.ts`, `mic-profiles.ts`, `dictation-audio.ts`): done, not tried with a real microphone

`dictation.blood` decides; `mics.blood` is the choice of the microphone, `recordings.blood` the files, `pill.blood` where the pill goes,
`sound.blood` silence and speed, `transcribe.blood` what helmd is sent.

- Tap toggles, hold talks. Escape cancels. Says at once when helmd isn't there. Keeps the display awake.
- The pill: over full-screen apps, never takes the keyboard, dragged and remembered per display, level bars, time, notes, the
  microphone list; gone 1.4 seconds after done, 3.2 after an error. Hidden from no screenshot, unlike the clip controls.
- Sound goes to `~/.helm/dictation/recordings` every 2 seconds, as a WAV file that is whole after each, so a crash loses nothing. It is
  made into a small M4A before it is sent. Keeps 30 finished ones, and all that couldn't be written down.
- Stops 380 ms after the key (80 when it was quiet already). Pieces are sent at pauses, for cloud engines, and polished at the end.
- Microphone: the one remembered for the devices connected now, or a named one (`microphones.json`), and until one was chosen the one
  macOS uses; one picked in the pill counts for now; unplugged while recording, the next one goes on in the same recording.
- Puts the text into the app in front with ⌘V and gives the clipboard back, pictures too; copies only, and says so, without
  Accessibility. When macOS would ask about reading the clipboard each time, the text stays on it.
- The menu's line for a key that doesn't work. `dictation.*`, `recordings.*`, `microphone.*`.
- For another module: `app.tell("dictation", "ask", who)`, and `who` hears `said` with the words. `point` hears `dictation` with "yes" or
  "no" when the settings change.
- Left out: "Raw 16kHz capture" turned off, which had Chromium take out noise and even out the volume. It is always raw.
- `HELM_DICTATION_SOUND`, only in a test build, is a WAV file that is listened to instead of a microphone. The clipboard is one of its own then.

### point: Ask Helm (`screen-point.ts`, `screen-point-helper.ts`, `screen-point-html.ts`, `src/lib/point-ask.ts`, `point-context.ts`): done, not tried with Accessibility or Screen Recording

- ⌘J opens the composer at once, over any app, without coming to the front. What was in front is read behind it: app, window,
  text, address, a picture of 1600 pixels at most. `×` drops it. Not read when a page opened it (`pointAsk.start`), nor over a
  window of Helm's own. Return waits 1.2 seconds at most for it.
- Point at screen: an overlay that marks what is under the pointer through Accessibility, or a dragged rectangle, which works
  without. Escape brings back what was attached before.
- Sends the question with its context and picture as the first message of a new chat, once even when tried again, and then opens
  that chat in Ardia, where the answer comes. What went wrong is said beside the question. Dictation into the composer.
- Without a permission it reads or pictures less, and never makes macOS ask. Keeps 40 pictures. Follows light and dark.
- `pointAsk.get`, `.set`, `.start`. The key is in `ask.json` in the app's folder.
- Left out on purpose: the small chat with the streamed answer, Copy and links. Electron's app closes it for Ardia as soon as the
  question is in, so nobody sees it. The agent choice, too: there is one Helm.
- A test build writes what native was told to `point.jsonl` in its folder.

### clips (`clips.ts`, `clip-panel.ts`, `clip-hud-html.ts`, `clip-camera-bubble.ts`, `multipart-upload.ts`, `src/lib/clip-recorder.ts`): done, not tried with a real screen, camera or microphone

- Rules in `src/clips.blood`; what is on disk, sending and exporting in `src/clip_files.blood`; windows and the key in
  `native/Clips.m`; recording in `native/ClipCapture.m`. The rules reach the native part through `Recorder`, which a test replaces.
- The panel: screen or window with pictures, camera, microphone, computer sound, countdown, title, transcript, Hub. Remembers all
  but screen and title (`clips/choices.json`). For half a second after it appears a press does nothing.
- ⇧⌘2 opens it, or stops the recording. Only the released app takes the key. Pill with time, Pause, Restart, Discard, Stop; menu
  lines and title; the display stays awake.
- Camera bubble while recording, and in the picture once. The app's own windows are never recorded or offered.
- Clips are MP4 (H.264 and AAC) now, not WebM: Apple's encoder makes nothing else, and helmd and the Hub store both. **Not checked: that Ardia plays H.264.** It
  goes to the disk in whole pieces of two seconds, so what a crash leaves can be played. Before it is sent it is written once more in
  the usual form, without encoding it again: once, also when helmd refuses it again and again.
- 2.8 Mbit/s as in the Electron app, and never more than 4: an hour always fits into the 2 GB that Clips takes, 90 minutes
  mostly. In the last five minutes the pill counts down, then the recording ends and is sent.
- Quit saves and sends first (`app.hold`). A closed window, Stop Sharing or a full disk ends and saves.
- Discard and Restart note it in `meta.json` at once; the files go when the recorder has let go of them, or at the next start.
- What it says about a clip leads to that clip, once it is in Clips, and takes the place of no other clip's.
- Sends to `/api/clips/upload` with an id of its own, so twice makes one; then transcript and Hub at once, so the link waits for no
  words. A second clip's link waits for the one before it, where Electron's app uploads both together. What is left over is sent when
  helmd is back, and every 5 minutes. The menu counts what isn't sent and opens its folder. What Electron's app left in the same
  folder is sent too.
- `clips.export`: reads the clip from helmd by id, asks where in its own dialog. macOS itself copies and trims an MP4; everything
  with WebM needs ffmpeg.
- `recorder.open` only shows the panel.
- Not as in Electron's: the microphone is recorded as it is, without Chromium's echo and noise removal.
- `HELM_CLIPS_PRETEND=1` lets a test build record pictures and a tone it makes itself: `try.ts clip clipcrash clipquit clipsend clipfull cliplink`.

### search (`search-panel.ts`, `src/lib/search-*.ts`, `SearchPanel.tsx`): done, not tried with a real Ardia

`search.blood` is the panel, `search_list.blood` which things fit and in what order, `search_source.blood` Helm's own things, `native/Search.m` what is seen.

- The panel over the upper part of Ardia's window, without Helm coming to the front; Esc, ⌘P, ⌘W or a click elsewhere closes it.
- Helm's plugin in Ardia has the key, not this app. It calls `search.open` with its tabs, then `search.more` with bookmarks and visits.
- Too late after 1.4 seconds: then the browser prints. Tabs and bookmarks are forgotten when it closes, and never logged.
- Helm's lists come two seconds after helmd is there, and again at each opening; words inside chats from helmd once the person pauses.
- Goes to a tab, page, project, chat or action. A project's chat is made when it has none. The panel goes once that is there, or after
  0.4 seconds: sooner, macOS can give the keyboard back to the window it was called from.
- It is AppKit, not the React page in a `WKWebView`: that would be three more processes of WebKit's for one list. **So the rules
  are there twice while Linux keeps the Electron app.** 4,000 made-up cases gave the same score in both. 5,000 chats take 4 to 7 ms a key.
- A test build shows what it has in `search.json`.

### feed: what helmd tells everyone (`src/background.ts`, `src/lib/attention.ts`, `app-notices.ts`, `store/useHelmStore.ts`): done

- helmd's event stream with the last number seen, so nothing is missed. It asks only for the kinds it uses, not for answers as
  they are written. After each connection it also asks for the lists, again after 3, 6 … 300 seconds when that fails.
- Chats that wait and chats with something new, each once, 8 in the menu, then Show All Chats; Mark All as Read leaves the
  waiting ones. A new one counts after 1.5 seconds, in case it is being read.
- Says when a notification is due, for `notices`. A reply that ended while the connection was broken is still said; Electron's app lost it.
- Says once that an agent waits (`waiting-notices.ts`), by the chat's name and never by what is asked. What was said is in `asked.json`, as
  ids only. A page that shows such a chat says so (`chat.onScreen`). A run that waits on another computer counts for a day.
- Names chats without the task key ("T-554: …"), as Ardia's tabs do, from the tasks that `search` has.
- Tells `updates` what helmd knows, and when helmd wants this app to update itself.

### notices (`notices.ts`, `src/lib/app-notices.ts`): done, not tried with macOS; `feed` decides when

- `helm.notices.show(mut app, Notice { text, chat, … })`: one per chat, replaced by a newer one; a click leads to its place, also
  after Helm was opened again. `read: true` for a reply on screen: then it is shown only while Ardia isn't in front.
- `helm.notices.read` takes the one of a chat away, once that was read here or elsewhere. One with `asks` stays until `.answered`.

### power: sleep and waking: done, real sleep not tried

- Tells helmd `power.sleeping` and `power.woke`, one after the other and never both at once, so that the person's other computers
  go on with its chats. The sleep waits for helmd's answer, 2 seconds at most. Waking is said again until helmd took it, 10 times.
- A helmd that doesn't know these calls refuses them, and nothing else happens.

### updates (`updater.ts`, `src/lib/desktop-updates.ts`): done

- `src/updates.blood` decides, `src/install.blood` does the slow part, `src/lock.blood` is the lock shared with helmd's updater.
- The one line in the menu: check, checking, update to, updating. What a check found comes as a notification. An answer of
  helmd's that didn't reach GitHub counts as "could not look"; Electron's app then said "is the newest version".
- What is new comes from helmd (`system.update_status`): when the link comes up, and every 15 minutes. Opening the menu starts a
  quiet `system.update_check` when the last check is older than 5 minutes. Pressing "Update to Latest (…)" checks first, then
  installs the newest release found (or the remembered one if the check fails).
- Downloads the disk image from Helm's GitHub releases only, through `NSURLSession`, and goes on where a broken connection
  stopped. Checks `SHA256SUMS.txt`, then the signature, swaps the app while holding the lock, puts the old one back if that fails,
  and starts again quietly. Falls back to `gh` for a private repository.
- Puts in only an app with Helm's bundle id (`dev.helm.desktop`), of the requested version, compatible with this Mac's macOS version
  (`LSMinimumSystemVersion`), and signed by the developer who signed the installed one. A `--release` build without a developer's
  signature can't update itself.
- Waits for a recording. Quit during the swap waits for it, and then Helm starts again. Only for `/Applications/Helm.app`.
- helmd knows this app by the address it listens to its events with (`registration`, platform `darwin-arm64`), and tells it to update
  itself by an event (`command`).
- **helmd updates this app, too, without asking it.** It counts `/Applications/Helm.app` as part of this computer: with automatic
  updates on, after "Update entire network", or after "Update" beside this computer it swaps the app itself
  (`installMacApp` in packages/daemon/src/updates/installer.ts), ends it with SIGTERM and opens the new one. So there is no line in
  the menu, no waiting for a recording to end, and it isn't a quiet start, so Ardia comes to the front. What is being
  recorded is saved (25 seconds at most), and the new one waits for that.
- Left out: progress in percent, which only Electron's hidden page got; locks from before they had owners.
- A test build updates itself only from `HELM_UPDATE_FROM`, a pretended GitHub on this computer (`try.ts update`).

### report (`sentry.ts`, `telemetry.ts`, `diagnostics.ts`, `process-memory.ts`): done

- Crash reports with a switch that counts at once (`telemetry.json`); the same choice for helmd through `helmd_env`. Where they
  go comes from the build (`HELM_SENTRY_DSN`, `HELM_BACKEND_SENTRY_DSN` for `build.sh`) or the environment.
- No Sentry in the app. A trap's last words are in `logs/errors.log`, and macOS writes a report of any other crash; the next
  start looks for both after ten seconds and sends an envelope of its own. So a crash is told at the next start, and only
  crashes are: no hangs, no errors that were caught. Addresses without names in them need the symbols of that build.
- `src/clean.blood` cleans every log line, and diagnostics once more, by the rules of `redactDiagText`.
- `diagnostics.get`: versions, memory, permissions, the last 300 log lines. `logs.open`.

### Releases

- `.github/workflows/release.yml`, job `release-macos`: tests (`blood check`, `blood test`), compiles `helmd` and web pages,
  builds and signs with the Developer ID, notarizes and staples `Helm_<version>_aarch64.dmg`, and verifies the DMG
  (`scripts/verify.sh`). `publish-release` requires it — when it fails, there is no release.
- `.github/workflows/mac-app.yml`: checks, tests and builds it unsigned, on pull requests and master. Apart from CI, as releases wait for that.
- The compiler is the version in `package.blood`, from Blood's releases on GitHub, checked against `blood.sha256`. A new version needs
  both changed, `bun test scripts/release` says so.

### cli: the `helm` command (`cli-install.ts`): done, asking for an administrator not tried

- Links `helm` and `helmd` into `~/.local/bin`, and `/usr/local/bin` when that can be written, at each start.
  Never over somebody else's file. `cli.install` may ask for an administrator. `cli.status`.
- A test build has `user-bin` and `system-bin` in its own folder instead, and never asks.
- An app that macOS runs from a passing place (downloaded and never moved) makes no links: they would lead nowhere the next time.

### links (`deep-links.ts`, `default-browser.ts`, `page-calls.ts`): done, not tried with macOS handing over a link

- `helm://join?link=…` to Settings › Helm Hub, which asks. The link works once for whoever has it, so it is never logged.
- `helm://chat/…` to its chat or App; `http(s)` to Ardia while Helm is the default browser, never with a password in it.
  AppKit's `open` arrives here as the kind `open`. The released app takes `helm://` for itself at each start.
- `cloudFolder.open`: the folder helmd names; one that looks like a file or an app is only shown. `browserSettings.open`.
- Left out: `slack://`. macOS never gave it to Helm, which doesn't claim it.

### Gone with Electron

The hidden page, its origin rewriting and crash restarts; `helm-mac-panel.mm` (a real `NSPanel` doesn't activate the app);
the helper processes; IPC channels; preload scripts; writing `pods.json` back (`pods.ts`), which helmd keeps current itself.

The folder stays `~/Library/Application Support/@helm/desktop`, so that `ardia.json`, `telemetry.json` and clips that weren't
sent are preserved across the upgrade from Electron. Any leftover Chromium files in it are left alone.

**Not shared:** remembered and named microphones (Electron's ids were Chromium's own and mean nothing outside it), Ask Helm's key and choices, and
the recorder's last choices. This app stores its own in `microphones.json`, `ask.json`, and `clips/choices.json`.
