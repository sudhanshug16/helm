# Making it feel good

## The address says Helm

`toolbar.omnibox` is wrapped for Helm's own tabs (`src/address.tsx`). The label shows while the pointer is elsewhere.
Ardia's own field stays under it, unseen until the pointer rests there, so the real address, dragging, the menu and site controls all still work.
A small Ardia window (Little Ardia) keeps the plain address: it has no such slot.

## Asking from a New Tab

"h", a space and a question, then Enter, starts that chat. Anything else is a search, as before.
It is an entry in Ardia's own `omniboxProviders` setting (`src/ask.ts`). Other entries stay. If "h" is taken, or the
person removed the entry, nothing is added.

The entry opens `#new&key=<key>&ask=<words>`. Any website can link to that page, so Helm sends the words only when the
key is the plugin's own; otherwise they wait in the field. The words leave the address as soon as the page has read them.

## New Chat before Helm answers

A page of Helm's asks helmd for some twenty lists and shows itself when all are in. An empty New Chat needs none of them, so its
field is there as soon as the page's own scripts run, and stays the same field when the lists arrive: nothing typed is lost.

- **Enter before that** waits for the connection: "Waiting for Helm… Keep this page open. Take back". The words stay in the field
  until helmd has them, so a reload or a closed tab leaves them unsent, as with any draft.
- **Files** go up once Helm is there; Send waits for them. The model picker and dictation come then, too.
- **With helmd away** the field stays, with "Helm isn't running. Retry". A page that has to sign in asks for the token instead.
- Chats that exist already gain nothing from this: their messages show about 0.2 seconds after helmd has answered.

`run/newchat` does this with a real keyboard.

## Browse / Chat

For those who don't like to type "h": the same small pair on Ardia's New Tab and on Helm's empty New Chat page. Either
side opens the other page in the same tab, with the cursor in its field. It is not Ardia's field changing its job: a
plugin can't read or redirect that field, so Chat is Helm's real New Chat page.

- The page shows the pair only when the plugin answers it, so never in another browser, and only until the first message.
- Typed words stay with the tab. A file that was added would go with the page once the tab moves on, so then the chat
  page stays where it is and Browse shows a New Tab beside it. The same in a split, where Ardia shows no New Tab page.
- Ardia keeps the chat page alive behind the New Tab, so coming back is instant. Going from there to another
  address of the same page, as "h" or All chats do, needs it loaded anew (`again=1` in the address), or nothing happens.
- Words typed while the page still loads wait for its field. But Ardia hands the keyboard over in the moment the page
  changes, and keys typed then go nowhere: some 0.2 s, in the first half second after the press here, later on a slow or hot
  computer. Coming back to a chat page that is still alive has no such gap.
- While Helm isn't running, the New Tab shows neither the pair nor the links: they would open a dead page.
- The Tab key doesn't go from Ardia's field to the pair, with or without the plugin. On the chat page it reaches Browse.

`run/browse` does this with a real mouse and keyboard.

## Who gets the keyboard after a click

A press anywhere in a plugin's view moves Ardia's keyboard focus to that view, and nothing lets a plugin give it back:
after a click on a chat in the sidebar, on New, on Helm's mark or on a link in the New Tab, the page came up and typing
went nowhere. Only Ardia's own buttons keep a press to themselves, so one lies unseen under each of ours (`src/press.tsx`).
It has a name, so a screen reader should find New, each chat and Helm's settings as buttons, which our own views can't be.
Not tried with one.

- Not solved: a click on an empty part of the New Tab takes the cursor out of Ardia's field, which it doesn't without the
  plugin. One click in the field brings it back.
- On Linux every second click between loaded tabs leaves the page without the keyboard in plain Ardia as well.
- None of this showed on the test screen until it had a window manager. `tools/ardia-scratch` starts Openbox when it is
  unpacked in `wm/pkg` of the cache folder. How a Mac behaved before and behaves now is not known.

## Notifications without the second sound

Slack's page plays a sound of its own, and the system plays one for the notification. Muting the tab takes both. The plugin
has the site ask for a silent notification instead (`src/silent.ts`, `src/silent-page.ts`): it still shows, and Slack's own
sounds stay, calls included. On for `app.slack.com`, off for every other site. "Silence This Site's Notifications" and "Let
This Site's Notifications Sound" switch the site of the tab on screen, and are kept.

- The script runs in the page's own world and gets no way to the plugin. It sets `silent` and leaves out `vibrate`, which a
  browser refuses together with it. It reads no title or text and sends nothing.
- On a Mac Ardia puts its own `Notification` in the page, by its source always before a plugin's script. `ardia-tests/silent.test.ts`
  runs that part of Ardia's own script in both orders. On Linux it doesn't, so the real run here shows the browser's own.
- A notification raised inside a site's service worker keeps its sound: no page script reaches there. Whether Slack raises
  any that way is not known.
- A tab that was open before the plugin started is told as well, without a reload.
- The list of sites for the script is fixed when the plugin starts. Changing it later makes Ardia start all page scripts of
  the plugin again, and Helm's open pages lose their link. So until the next start, a page of a site that was just switched
  is told when it has loaded, not before.
- A switched site's own frames are told only from the next start too.
- The commands don't see private windows. Used from one, they switch the site of the last normal window, which the message names.
- The tab's right-click menu has no line for it. Ardia puts a plugin's line below the menu, outside its panel, and leaves
  the menu open after a click.

`run/silent` reads what reaches the desktop, the silent hint included. The Mac's sound, and tabs that use the Safari
engine, were not tried.

## Marks in the sidebar

A mark has the end of the row to itself: a title that is too long ends before it, just where it ends beside Ardia's close button.
That button takes the mark's place under the pointer, so nothing moves. All marks have one size and one place.

- Unread and waiting are for the person: a filled mark, and a heavier title in full ink, except on the chosen row,
  where the person already is. Running is a thin ring, and its title stays as it is. Shape tells the three apart as well as colour.
- A task's chat has the task's title without its key ("T-554: "): in its row, its page title and so Ardia's history and Ctrl+Tab, in
  notifications and the menu. Helm stores it with the key, and ⌘P finds it by that. Only a key Helm added goes, never one in a
  name someone typed. A tab asleep since before a new name shows it in the row at once, elsewhere in Ardia once it is loaded.
- A row with a mark is still Ardia's own row, only shorter (`ended.tsx`), so its menu, drags, name field and selection stay. Ardia has
  no setting for a heavier title: the plugin lays the same title over it twice more, a little to the right.
- Only one mark shows. Ardia's own ring while a page loads, and the number it reads from a title like "3 new messages", are cut
  off where ours is. A tab agents use shows Ardia's ring while it loads.
- Ardia draws the light shape of the chosen row by the width the row had when the sidebar was last built. The plugin has it
  built once more when a mark on that row comes or goes. In a profile with a theme of its own that shape is see-through, and two
  pieces of it would show where they meet: it ends before the mark there.
- Ardia loses what the pointer does in the moment it draws a plugin's view anew, and a turning mark is drawn seven times a second.
  So a view around the row that is never drawn again listens for the pointer (`pointer.tsx`).
- Sizes follow Ardia's interface scale, sidebar text size and minimalism mode.
- Several rows chosen at once: the shape of one with a mark ends before the mark. The plugin isn't told which are chosen.
- A new name for an unread or waiting chat that isn't chosen: the old one lies over the field until the first key.

`run/rows` measures this in pictures of the real sidebar, light and dark.

## Selecting and citing

Measured in a chat of twenty long answers with three jobs running and an answer streaming in. The ticking times redraw only the
bar they are in, never a message. What broke selecting was this:

| | Before | Now |
| --- | --- | --- |
| At the newest words while an answer streams in: the list moves under a drag | 8 to 12 times | never |
| Selected by a drag over a paragraph of 159 characters then | 337 to 421 | 159 |
| A part of an answer is selected when the answer ends | selection gone | stays |
| Cite after a drag that is the first press in a page, 6 tries | 0 | 6 |

- The list follows an answer again once nothing is selected. "Jump to latest" shows meanwhile.
- **On Linux a press takes the focus from the page for a moment and gives it back**, before the page hears of the press. Cite used
  to go in that moment, so a press on it landed on the text below. It now goes only when the focus stays away for 200 ms.
- Ardia's own "Search" over selected text lies where Cite is, so Helm's look turns it off. A look that was on before that gets it once,
  at the next start; someone who turns it on again keeps it. "Restore My Look" gives back what was there.

`run/select` does this with a real mouse.

## Speed

Time from opening a chat's page to its messages on screen, middle of several runs, on Linux with software drawing.
Old and new pages took turns, with 300 chats in the data:

| | Before | Now |
| --- | --- | --- |
| Short chat | 515 ms | 239 ms |
| Long chat (320 messages) | 609 ms | 363 ms |

- React holds a late part of a page back for 300 ms once a spinner has shown. The chat view now loads before the first render.
- A chat's messages load beside the lists instead of after them, and once more behind the scenes for anything new.
- Resting the pointer on a sleeping chat for 130 ms loads it, so the click shows it at once. Passing over loads nothing.
- The running mark redrew the window 11 times a second, once more for every running chat. All marks now turn on one beat, 7 times a second.

`SEED_HEAVY=1 tools/helmd-scratch start`, then `node e2e/speed.mjs`. `SLOTS=4,5` compares two helmds in turns.
Compare only numbers taken in turns, with pauses: a hot computer takes up to three times as long.

`run/feel` does all of this with a real mouse and keyboard.

## Not known yet

- None of it ran on a Mac. The timings there will differ.
- Loading on hover adds memory until Ardia puts the tab back to sleep by itself.
- One view of a plugin is drawn in every window and isn't told in which. In a private window Helm's links on the New Tab are
  left out, and New is light, as those windows are always dark: decided by the window in front.

## Bookmarks that come back

A bookmark tile that is unpinned, dragged out of the grid or into a tab group goes back once, to its place, folder, name and
home address, with its page still running (`keep.ts`). It takes about a quarter of a second and looks like the tile slipping
back. A line at the foot of the sidebar says so. Unpinned again within a minute, it goes.

- There is no "Unpin Anyway": Ardia lets a plugin make a tile (`pins.createFolder`), but has no call for it that unpins one.
- Ardia tells of an unpin only afterwards, and never who did it. A script's unpin is therefore put back once, too.
- With Ardia's sync on nothing is put back: it might undo, here, what was meant on another computer. Nor without a sidebar, in
  a private window, for a tab moved to another window or profile, or for one put into a split. With two windows open on the
  same bookmarks it stands as well: the tile is another tab in each, and Ardia would make two of it.
- One drag can come as several changes of the same tab. Whatever stands has to be forgotten at once.
- With a pinned group below the tiles the selected bookmark keeps Ardia's own coloured face: ours is placed from the bottom of
  that part of the sidebar.
