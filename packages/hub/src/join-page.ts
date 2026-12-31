import type { HubInvite } from "@helm/protocol";
import { RELEASES_PAGE, type System } from "./downloads";

export interface JoinPage {
  invite: HubInvite;
  link: string;
  helmUri: string;
  system: System;
}

const esc = (text: string): string => text.replace(/[&<>"']/g, (ch) => `&#${ch.charCodeAt(0)};`);

/** "3 days", "10 minutes": the Hub does not know the reader's time zone. */
export function timeLeft(expiresAt: string, now = Date.now()): string {
  const minutes = Math.max(1, Math.round((Date.parse(expiresAt) - now) / 60_000));
  const [n, unit] = minutes < 90 ? [minutes, "minute"] : minutes < 36 * 60 ? [Math.round(minutes / 60), "hour"] : [Math.round(minutes / 1440), "day"];
  return `${n} ${unit}${n === 1 ? "" : "s"}`;
}

const button = (href: string, text: string) => `<a class="btn" href="${esc(href)}">${text}</a>`;

function getHelm({ system, link }: JoinPage): string {
  // On Windows the download holds one program, `helmd.exe`.
  const command = `<pre>${system === "windows" ? "helmd" : "helm"} hub login ${esc(link)}</pre>`;
  const all = `<a href="${RELEASES_PAGE}">All downloads</a>`;
  switch (system) {
    case "mac": return `${button("/download/mac", "Download for Mac")}<p class="small">For Macs with an Apple chip. ${all}</p>`;
    case "linux": return `${button("/download/linux", "Download for Linux")}<p class="small"><a href="/download/deb">Debian and Ubuntu package</a> · ${all}</p><p class="small">On a computer without a screen, run:</p>${command}`;
    case "android": return `${button("/download/android", "Download for Android")}<p class="small">Android asks once if this browser may install apps.</p>`;
    case "iphone": return `<p>There is no Helm download for iPhone and iPad yet. Open this link on your computer instead.</p>`;
    default: return `<p>There is no Helm app for ${system === "windows" ? "Windows" : "this system"} yet, only its command line. ${all}</p>${command}`;
  }
}

/** The page of a join link. Without `page`: the link is used, expired or unknown. No script runs on it. */
export function joinPageHtml(page?: JoinPage): string {
  const title = page ? `Join ${esc(page.invite.hubName)} on Helm` : "This link no longer works";
  const body = page
    ? `<h1>Join ${esc(page.invite.hubName)}</h1>
<p>This link is for ${esc(page.invite.name || page.invite.email)}${page.invite.name ? ` (${esc(page.invite.email)})` : ""}.</p>
<ol><li><h2>Get Helm</h2>${getHelm(page)}</li>
<li><h2>Open Helm and join</h2>${button(page.helmUri, "Open Helm")}<p class="small">Nothing happens? Install and open Helm once, then come back here.</p></li></ol>
<p class="small">The link works once, for ${timeLeft(page.invite.expiresAt)} more. Do not share it.</p>`
    : `<h1>This link no longer works</h1><p>It was used already, or it is too old. Ask the person who sent it for a new one.</p>`;
  return `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><title>${title}</title><style>
:root { color-scheme: light dark; --bg: #f7f7f8; --card: #fff; --line: #e2e4e8; --text: #16181d; --soft: #5d6470; --main: #16181d; --on-main: #fff; }
@media (prefers-color-scheme: dark) { :root { --bg: #08090b; --card: #13161b; --line: #2a303a; --text: #e6e9ee; --soft: #a0a8b6; --main: #dfe3ea; --on-main: #0b0c0f; } }
* { box-sizing: border-box; }
body { margin: 0; min-height: 100vh; display: grid; place-items: center; padding: 24px 16px; background: var(--bg); color: var(--text); font: 16px/1.5 system-ui, -apple-system, "Segoe UI", Roboto, sans-serif; }
main { width: 100%; max-width: 460px; padding: 28px; background: var(--card); border: 1px solid var(--line); border-radius: 16px; overflow-wrap: anywhere; }
h1 { margin: 0 0 6px; font-size: 24px; line-height: 1.25; } h2 { margin: 0 0 10px; font-size: 16px; } p { margin: 0 0 10px; }
ol { margin: 24px 0; padding-left: 22px; display: grid; gap: 24px; } li::marker { color: var(--soft); font-weight: 600; }
.small { margin: 10px 0 0; font-size: 14px; color: var(--soft); } a { color: inherit; }
.btn { display: block; background: var(--main); color: var(--on-main); padding: 12px 16px; border-radius: 10px; text-align: center; text-decoration: none; font-weight: 600; }
.btn:focus-visible { outline: 3px solid #6b9bff; outline-offset: 2px; }
pre { margin: 10px 0 0; padding: 10px 12px; border: 1px solid var(--line); border-radius: 8px; font-size: 13px; white-space: pre-wrap; user-select: all; }
</style></head><body><main>${body}</main></body></html>`;
}
