// With real X key presses. Also the look command, the sidebar and restarts.
import { readFileSync } from "node:fs";
import { execFileSync } from "node:child_process";
import assert from "node:assert/strict";
import { ardia, named, run, seed, sleep, suite, until } from "./lib.mjs";
const app = ardia(process.env.NAME ?? named("d2"));
const ids = Object.values(await seed({ op: "ids" })); // the other suite opens and archives chats and restarts helmd meanwhile
const settle = () => sleep(250);
await suite([
  ["ready", async () => {
    await until("chats", async () => (await app.tabs()).filter((tab) => /#thread=/.test(tab.url)).length >= 4);
    for (const name of ["mail", "studio"]) await app.call("new_tab", { url: `http://127.0.0.1:4391/${name}.html` });
    await until("loaded", async () => (await app.active()).title === "Studio", 15000);
  }],
  ["Ctrl+1-9 is one run: bookmarks, then tabs and chats, with a page focused", async () => {
    const order = [...(await app.tabs()).filter((tab) => tab.pinned), ...(await app.tabs()).filter((tab) => !tab.pinned)];
    const last = order.length;
    for (const digit of [last - 1, 1, 2, 3, 9]) {
      await app.call("activate_tab", { tab: order[last - 2].id }); await settle(); app.keys("click", 800, 500); await settle();
      app.keys("ctrl", digit); const want = digit === 9 ? (await app.tabs()).at(-1) : order[digit - 1];
      await until(`Ctrl+${digit} -> ${want.title || "New Tab"}`, async () => (await app.active()).id === want.id, 2500);
    }
    return order.map((tab) => tab.title || "New Tab").join(", ");
  }],
  ['the "+ New" row opens a New Tab, and uses an unused one again', async () => {
    app.shot(`${app.dir}/e-keys.png`);
    const y = async () => 177 + 37 * (await app.tabs()).filter((tab) => !tab.pinned).length; // first row, then one row height each
    const blank = (tab) => /^(ardia:..newtab.?)?$/.test(tab.url), blanks = async () => (await app.tabs()).filter(blank);
    for (const tab of await blanks()) await app.call("close_tab", { tab: tab.id });
    await settle(); app.keys("click", 130, await y()); await until("new tab", async () => blank(await app.active()));
    await settle(); app.keys("click", 130, await y()); await settle(); assert.equal((await blanks()).length, 1, "an unused New Tab is used again");
  }],
  ["Ctrl+Alt+N opens New Chat from Ardia's own interface", async () => {
    const draft = (await app.tabs()).find((tab) => tab.url.endsWith("#new")); if (draft) await app.call("close_tab", { tab: draft.id });
    await app.input({ type: "key", key: "ctrl-alt-n" }); await until("draft", async () => (await app.active()).url.endsWith("#new"), 2500);
  }],
  ["the sidebar cannot be hidden", async () => {
    const shown = async () => JSON.stringify((await app.call("windows.get", { window: (await app.call("windows"))[0].id })).tabsShown ?? (await app.call("windows.get", { window: (await app.call("windows"))[0].id })));
    const before = await shown(); 
    for (const keys of [["ctrl", "s"], ["ctrl", "shift", "l"]]) { app.keys("click", 800, 500); app.keys(...keys); await settle(); assert.equal(await shown(), before, keys.join("+")); }
    await app.command("toggleSidebar"); await until("shown again after the menu hid it", async () => (await shown()) === before, 2500); app.shot(`${app.dir}/e-sidebar.png`); assert.equal(await shown(), before); return before.slice(0, 80);
  }],
  ["Restore My Look puts every setting back", async () => {
    await app.command("helm.lookBack"); await settle();
    const before = await app.call("settings.get");
    const profile = async () => (await app.call("profiles.list"))[0];
    const { id, color } = await profile();
    await app.call("profiles.setLook", { profile: id, color: "blue", theme: "#cd6360" });
    const blue = (await profile()).theme;
    await app.call("profiles.setLook", { profile: id, color, theme: "#5540a8" });
    const original = await profile();
    await app.command("helm.look"); await until("look", async () => (await app.call("settings.get")).elementOutlines === false); await settle();
    assert.equal((await profile()).theme, null);
    await app.command("helm.lookBack"); await until("back", async () => (await app.call("profiles.list"))[0].color === color); await settle();
    assert.deepEqual(await app.call("settings.get"), before);
    assert.deepEqual(await profile(), original);
    // setLook({color}) would clear that preset itself. Check what Ardia saved to the scratch profile.
    await until("both custom presets restored", () => {
      const presets = JSON.parse(readFileSync(app.dir + "/data/session.json", "utf8")).profiles[id].presetThemes;
      assert.deepEqual(presets.blue, blue);
      assert.deepEqual(presets[color], original.theme);
      return true;
    });
    await app.command("helm.look");
  }],
  ["the native Work bookmark selects with a neutral raised face in both modes", async () => {
    await until("look", async () => (await app.call("settings.get")).sidebarWidth === 222);
    app.keys("click", 190, 114);
    await until("selected bookmark", async () => (await app.active()).title === "Work");
    app.keys("click", 810, 600);
    for (const [appearance, fill] of [["light", "ffffff"], ["dark", "535d70"]]) {
      await app.call("settings.set", { values: { appearance } });
      await sleep(600);
      const file = app.dir + "/bookmark-" + appearance + ".png";
      app.shot(file);
      // Away from the favicon and rounded corners, in the sole tile on this fresh profile.
      const pixel = execFileSync("ffmpeg", ["-v", "error", "-i", file, "-vf", "crop=1:1:110:114", "-f", "rawvideo", "-pix_fmt", "rgb24", "-"]);
      assert.equal(pixel.toString("hex"), fill);
    }
  }],
  ["a restart of Ardia keeps the same tabs, once each", async () => {
    const urls = async () => (await app.tabs()).map((tab) => tab.url).filter((url) => !/#thread=/.test(url) || ids.some((id) => url.endsWith(id))).sort(); const before = await urls();
    await sleep(1500); run("ardia-scratch", ["stop", app.name]); run("ardia-scratch", ["start", app.name], { CDP_PORT: "9378" });
    await until("up", async () => (await app.tabs()).length > 0, 15000); await sleep(2500);
    assert.deepEqual(await urls(), before);
    await until("page bridge stays unpinned", async () =>
      (await app.call("extensions.list")).find((item) => item.name === "Helm page scripts")?.pinned === false);
  }],
]);
