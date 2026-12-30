/**
 * Connect Slack: when the person clicks it, read their signed-in Slack web session out of an open Slack tab in Ardia and
 * hand it to this computer's helmd. The `d` cookie and the xoxc- tokens are the person's whole Slack account: they go
 * only to helmd, never to a page, an agent, a log or an error. Nothing here runs on its own.
 *
 * Ardia would let a plugin read any site's cookies this way. What keeps it to Slack is this file: the address and the
 * cookie's name are fixed, and nothing from outside reaches them.
 */
import { attach, detach, send } from "ardia/cdp";
import { activate, active, list, navigate, open } from "ardia/tabs";
import { agentsHold } from "./agents";
import { EXTRACT, isSettings, isSlack, isThisComputer, parseWorkspaces } from "./slack-parse";
import { helm } from "./store";

type Tab = { id: string; url: string; profile: string; private: boolean; loading?: boolean; asleep?: boolean; discarded?: boolean; unloaded?: boolean };
export type SlackResult = { workspaces: { teamId: string; name?: string; domain?: string }[] } | { needSignin: true } | { error: string };
const SLACK = "https://app.slack.com/";
const XOXD = /^xoxd-[A-Za-z0-9%+/=_-]{8,}$/;

/** The session in one tab, or undefined when nobody is signed in there. */
async function readTab(tab: Tab): Promise<{ cookieD: string; workspaces: ReturnType<typeof parseWorkspaces> } | undefined> {
  const { session } = await attach(tab.id) as { session: number };
  try {
    const cdp = async (method: string, params: object) => ((await send(session, method, params, null)) as { result: Record<string, any> }).result;
    const { frameTree } = await cdp("Page.getFrameTree", {});
    const { executionContextId } = await cdp("Page.createIsolatedWorld", { frameId: frameTree.frame.id, worldName: "helm-slack" });
    const workspaces = parseWorkspaces((await cdp("Runtime.evaluate", { expression: EXTRACT, contextId: executionContextId, returnByValue: true })).result?.value);
    if (!workspaces.length) return undefined;
    const { cookies } = await cdp("Network.getCookies", { urls: [SLACK] }) as { cookies: { name: string; value: string; domain: string }[] };
    const cookieD = cookies.find((cookie) => cookie.name === "d" && XOXD.test(cookie.value))?.value;
    return cookieD ? { cookieD, workspaces } : undefined;
  } finally { await detach(session).catch(() => {}); }
}

const sleeps = (tab: Tab | undefined) => !tab || !!(tab.asleep || tab.discarded || tab.unloaded);
/** After Ardia starts, tabs are asleep: the person is signed in there all the same. */
async function wake({ id, url }: Tab) {
  await navigate(id, url);
  const now = () => (list() as Tab[]).find((tab) => tab.id === id);
  for (let i = 0; i < 80 && (sleeps(now()) || now()?.loading); i++) await new Promise<void>((done) => { setTimeout(done, 100); });
}

let running: Promise<SlackResult> | undefined;
/** Workspace names on success, `needSignin` once a Slack tab is on screen to sign in, or a short `error`. */
export function connectSlack(): Promise<SlackResult> {
  return running ??= connect().finally(() => { running = undefined; });
}

async function connect(): Promise<SlackResult> {
  if (helm.link.state !== "live") return { error: "Helm isn't connected." };
  // The click came from the page on screen. An agent's click is a real one to a page too, so a tab agents hold never counts.
  const from = active() as Tab | null;
  if (!from || agentsHold(from.id) || !isSettings(from.url, helm.link.base)) return { error: "Open Helm's Settings yourself, then press Connect." };
  if (!isThisComputer(helm.link.base)) return { error: "Slack can only be connected to the Helm on this computer." };
  // Slack's other pages hold no sign-in. Another profile may be signed in as somebody else.
  const tabs = (list() as Tab[]).filter((tab) => !tab.private && tab.profile === from.profile && isSlack(tab.url));
  tabs.sort((a, b) => Number(sleeps(a)) - Number(sleeps(b)));
  const began = Date.now();
  try {
    for (const tab of tabs) {
      // The page stops waiting some time (slack-connect.ts), and must not be told late.
      if (Date.now() - began > 5000) break;
      if (sleeps(tab)) await wake(tab).catch(() => {});
      const found = await readTab(tab).catch(() => undefined);
      if (!found) continue;
      await helm.link.rpc("slack.session.sync", { source: "browser", ...found });
      return { workspaces: found.workspaces.map(({ teamId, name, domain }) => ({ teamId, ...(name && { name }), ...(domain && { domain }) })) };
    }
    if (tabs[0]) await activate(tabs[0].id);
    else await open(SLACK, { after: from.id, profile: from.profile });
    return { needSignin: true };
  } catch {
    // What went wrong may quote what was sent, so it is not passed on.
    return { error: "Couldn't connect Slack. Try again." };
  }
}
