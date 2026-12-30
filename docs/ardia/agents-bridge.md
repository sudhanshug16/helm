# Agents using Ardia's tabs

An agent that needs the browser the person is signed in to gets a tab in Ardia.

## The path

```
agent --helm_browser_open / _action / _close--> helmd --/ws/chrome-ext--> Helm's plugin --ardia/cdp--> the tab
```

The messages are `ArdiaMessage` in `packages/protocol/src/mesh.ts`, helmd's end is `ArdiaHub`. Helm once had a Chrome extension
on the same address. The address, the mode name `user-chrome` and the capability name `chrome_extension` are from then. The address
stays because an Ardia that is open while Helm updates runs the old plugin until it restarts, and the capability because
computers tell each other that name and refuse one they don't know. An extension that is still installed is told no as soon as
it connects, whatever token it has. It then stops trying until Chrome starts it again (with the browser, or on a tab change
after a quiet time), so it still asks now and then until it is removed from Chrome.

## When Ardia isn't connected

- `helm_browser_open` with mode `user-chrome` fails with "Ardia is not connected", who has to do what, and that pages without
  a login work in `managed-pod`. Nothing is opened somewhere else instead.
- With mode `auto` it opens the page in helmd's own Chromium, signed out.
- `helm_browser_action` without a tab, mode `user-chrome`: another of the person's computers whose Ardia is connected does it.
  When there is none it fails the same way. In `auto`, helmd's own Chromium does it, before any other computer.

## Which tabs

- **Tabs an agent opened.** They open in the background, signed in as the person, and an agent may close them.
- **A tab the person hands over,** with the command "Let Helm Use This Tab". The same command takes it back. An agent
  cannot close it.
- **Never the rest.** Ardia is where the person does everything else.
- **Never Helm's own pages,** whoever opened the tab. Also refused: private tabs, and anything that is not http or https.

The address is checked before every DevTools command, because a page can move by itself. Whatever is read from a page comes
back with the page's own address, and is dropped if that is one agents may not see.

## Connect Slack

Settings › Integrations › Slack has one button. The person's click on it makes the plugin read their session from a Slack
tab that is open in Ardia and send it to helmd on this computer. Without a signed-in tab it brings Slack up and says so.
Nothing reads it at any other time.

| Who might start it | What stops them |
| --- | --- |
| A script on a Helm page | The plugin listens for the click itself, outside the page's reach, and takes only trusted ones. No message starts it. |
| An app made by an agent, or HTML in a chat | They run in a sandboxed frame. The plugin's script is not in frames, and looks only at the top Settings page. |
| An agent with a browser tab | Agents are refused Helm's pages before every command, and the plugin also refuses when an agent holds the tab on screen. |
| Another web site | It cannot reach the plugin's script. A click counts only once the page has been in front for a moment, so a site can't open it under a double click. helmd refuses requests by their origin. |

The values are in the message to helmd and in the secrets of helmd on this computer: not in the page, a log or an error.
The session stays on this computer (`LOCAL_ONLY` in `packages/daemon/src/secrets.ts`), so Slack tools work only on computers
where Slack was connected. `src/slack.ts` reads one fixed address, and `ardia-tests/slack.test.ts` fails when that changes.

The tests use a made-up Slack. Not tried: Enterprise Grid, and more than one workspace.

## What the person sees

A tab an agent holds carries a small mark in the sidebar. "Stop Agents in Tabs" lets go of all of them at once. When an
agent asks for help (a login, a captcha), its tab comes to the front and the agent stops until "Let Helm Use This Tab"
is used on it again.

## What an agent can do

Everything the protocol lists: read the page, click, hover, type, choose, press, scroll, wait, navigate, back, forward,
reload, screenshot, and answer a dialog. Refused: typing into, clicking or choosing in password,
one-time-code and card fields, and screenshots of a page that shows one, also inside web components and frames of the same
site. Copy, cut and paste keys are refused: the clipboard is the person's. The page scripts are the ones helmd uses
for its own browser, so both behave alike.

## Limits to work around

| Limit in 0.2.53 | Answer |
| --- | --- |
| The plugin can send at most 512 KB in one message | Screenshots go down in quality, then size, until they fit |
| DevTools screenshots stall on a background tab, or stop at 900 KB | Ardia's own `tabs.screenshot`, about 20 ms |
| `loading` pages read as half pages | Each step first waits up to 3 seconds for the page |
| 8 DevTools sessions for a plugin | One per tab while it is in use, let go after 30 seconds |
| Tab ids are text, helmd wants numbers | The plugin numbers them, from a start no other browser uses |
| A tab that sleeps has no page | It is woken by a reload before the next step (not tried) |

## Not built

Downloads and file uploads, frames from other sites inside a page, and Helm's separate managed browser, which stays.
A Safari-engine (WebKit) tab on a Mac should refuse with a clear message; that needs a Mac to see.

## Results

Tried with Helm's real tools (`helm_browser_open`, `_action`, `_close`, `_takeover`) against Ardia v0.2.53 on Linux;
`run/agents-live` runs it in about 15 seconds. The steps were made by the test, not by a model.

- Worked in a background tab without moving the person's: read, click, type (Devanagari too), choose, dialog, back,
  forward, reload, screenshots of the view and of the whole page. A page of pure noise came through at full size, 397 KB.
- Refused: password fields, screenshots of a login page, closing a tab the person handed over, and Helm's own pages, also
  under other names for this computer and when a page sent itself there.
- Asking for help brought the tab forward and paused it; handing it back let the agent go on.

Not tried: macOS and its Safari-engine tabs, a sleeping tab, frames from other sites, several agents at once, a real agent
run, private windows.

A whole-page screenshot lays the page out tall for a moment, which is visible if that tab is in front.
