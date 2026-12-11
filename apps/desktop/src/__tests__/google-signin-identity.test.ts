/**
 * Google Sign-In ("Couldn't sign you in — This browser or app may not be secure") in Helm's embedded
 * browser. Google's sign-in risk check rejects a Chrome UA that the page itself contradicts
 * (`navigator.userAgentData` lists only `Chromium`, `window.chrome` is empty), and it rejected Helm's
 * HTTP-only "Google Chrome" `Sec-CH-UA` spoof. Helm now presents Electron's own UA, header and JS
 * alike, on Google's sign-in hosts only, and never rewrites client hints.
 *
 * `FakeContents` models the Electron 45 behaviour measured with a real Electron 45.6.2 smoke run:
 * - `did-start-navigation` fires before `will-navigate`; preventing `will-navigate` / `will-redirect` cancels.
 * - `loadURL()` marks a webContents "UA overriding". Only then does `setUserAgent` reach its documents'
 *   JS (`navigator.userAgent`). `window.open` popups start non-overriding and use the session's Chrome UA.
 * - Re-issuing (`loadURL`) a popup that already committed a page without ever being `loadURL`ed drops
 *   `window.opener`. Re-issuing before its first commit keeps it.
 * - The main-frame `User-Agent` header comes from the session hook (`requestUserAgent`).
 */
import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import {
  attachSignInIdentity, browserIdentity, isGoogleSignInUrl, requestUserAgent, scrubUserAgent, userAgentForUrl,
  type BrowserIdentity, type IdentityContents, type PopupIdentityOptions,
} from "../../electron/browser-core";

const NATIVE_MAC = "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Helm/0.9.0 Chrome/156.0.8078.129 Electron/45.6.2 Safari/537.36";
const identity = browserIdentity(NATIVE_MAC, "45.6.2");
const CHROME = identity.chrome;
const SIGN_IN = identity.signIn;

/* ------------------------------------------------------------------------ */
/* Pure policy                                                               */
/* ------------------------------------------------------------------------ */

describe("Google sign-in identity policy", () => {
  test("only Google's account sign-in hosts are sign-in URLs (never Gmail / Docs / Meet / Drive / Search)", () => {
    for (const url of [
      "https://accounts.google.com/v3/signin/identifier?flowName=GlifWebSignIn",
      "https://accounts.google.com/o/oauth2/v2/auth?client_id=x&redirect_uri=https://slack.com/cb",
      "https://accounts.google.com/gsi/select",
      "https://ACCOUNTS.GOOGLE.COM/ServiceLogin",
      "https://accounts.google.co.in/accounts/SetSID",
      "https://accounts.google.de/",
      "https://accounts.google.com.br/",
      "https://accounts.youtube.com/accounts/SetSID",
    ]) expect(isGoogleSignInUrl(url)).toBe(true);
    for (const url of [
      "https://google.com/", "https://www.google.com/search?q=accounts.google.com", "https://mail.google.com/mail/u/0/",
      "https://docs.google.com/document/d/1", "https://drive.google.com/drive/my-drive", "https://meet.google.com/abc-defg-hij",
      "https://myaccount.google.com/", "https://calendar.google.com/", "https://github.com/login", "https://slack.com/signin",
      "https://app.slack.com/client", "https://youtube.com/", "https://www.youtube.com/watch?v=1",
      "http://accounts.google.com/", "https://accounts.google.com.evil.com/", "https://evilaccounts.google.com/",
      "https://accounts-google.com/", "https://evil.com/?next=https://accounts.google.com/", "about:blank", "not a url", "",
    ]) expect(isGoogleSignInUrl(url)).toBe(false);
  });

  test("identity: scrubbed Chrome UA for sites, Electron's untouched native UA for Google sign-in", () => {
    expect(CHROME).toBe("Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/156.0.8078.129 Safari/537.36");
    expect(CHROME).toBe(scrubUserAgent(NATIVE_MAC));
    expect(SIGN_IN).toBe(NATIVE_MAC);
    expect(SIGN_IN).toContain("Electron/45.6.2");
    // Not a different browser: no Firefox / Gecko impersonation, same Chrome version as the page's client hints.
    expect(SIGN_IN).not.toMatch(/Firefox|Gecko\/|rv:/);
    expect(/Chrome\/(\S+)/.exec(SIGN_IN)![1]).toBe(/Chrome\/(\S+)/.exec(CHROME)![1]!);
  });

  test("identity rebuilds Electron's UA shape when only an already-scrubbed UA is available", () => {
    const linux = browserIdentity("Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/156.0.8078.129 Safari/537.36", "45.6.2");
    expect(linux.chrome).toBe("Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/156.0.8078.129 Safari/537.36");
    expect(linux.signIn).toBe("Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/156.0.8078.129 Electron/45.6.2 Safari/537.36");
    const windows = browserIdentity("Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/156.0.8078.129 Electron/45.6.2 Safari/537.36", "45.6.2");
    expect(windows.chrome).not.toContain("Electron");
    expect(windows.signIn).toContain("Windows NT 10.0; Win64; x64");
    expect(windows.signIn).toContain("Electron/45.6.2");
  });

  test("User-Agent per URL: accounts.google.com gets Electron's UA; google.com, mail.google.com, github.com, slack.com keep Chrome", () => {
    expect(userAgentForUrl("https://accounts.google.com/v3/signin/identifier", identity)).toBe(SIGN_IN);
    expect(userAgentForUrl("https://accounts.youtube.com/accounts/SetSID", identity)).toBe(SIGN_IN);
    for (const url of ["https://google.com/", "https://www.google.com/", "https://mail.google.com/", "https://meet.google.com/x", "https://docs.google.com/", "https://drive.google.com/", "https://github.com/", "https://slack.com/", "https://app.slack.com/client"]) {
      expect(userAgentForUrl(url, identity)).toBe(CHROME);
    }
  });

  test("request headers: only main-frame navigations are pinned by URL; everything else keeps the tab's own UA", () => {
    expect(requestUserAgent({ url: "https://accounts.google.com/signin", resourceType: "mainFrame" }, identity)).toBe(SIGN_IN);
    expect(requestUserAgent({ url: "https://mail.google.com/", resourceType: "mainFrame" }, identity)).toBe(CHROME);
    expect(requestUserAgent({ url: "https://slack.com/", resourceType: "mainFrame" }, identity)).toBe(CHROME);
    // Subresources, XHR/fetch and iframes (e.g. the Google One Tap iframe on a third-party page) carry the
    // UA their document's navigator.userAgent reports, so Chromium's header is left alone.
    for (const resourceType of ["subFrame", "xhr", "script", "image", "stylesheet", "ping", "other"]) {
      expect(requestUserAgent({ url: "https://accounts.google.com/gsi/iframe", resourceType }, identity)).toBeUndefined();
    }
  });
});

/* ------------------------------------------------------------------------ */
/* Navigation model                                                          */
/* ------------------------------------------------------------------------ */

interface Doc { url: string; method: "GET" | "POST"; headerUa: string; jsUa: string; opener: boolean }
type Listener = (...args: any[]) => void;

/** A webContents as Electron 45 behaves (see file header). `redirects` plays the server's 302s. */
class FakeContents implements IdentityContents {
  ua = CHROME;
  overriding: boolean;
  url = "";
  opener: boolean;
  loads: { url: string; options?: { userAgent?: string; httpReferrer?: unknown } }[] = [];
  docs: Doc[] = [];
  private everLoaded = false;
  private deferred: (() => void)[] = [];
  private listeners = new Map<string, Listener[]>();

  constructor(readonly redirects: Record<string, string>, readonly popup = false) {
    this.overriding = !popup;
    this.opener = popup;
  }

  get defer() { return (fn: () => void) => { this.deferred.push(fn); }; }
  get last(): Doc { return this.docs[this.docs.length - 1]!; }

  getUserAgent() { return this.ua; }
  setUserAgent(ua: string) { this.ua = ua; }
  getURL() { return this.url; }
  isDestroyed() { return false; }
  on(event: string, listener: Listener) { this.listeners.set(event, [...(this.listeners.get(event) ?? []), listener]); return this; }

  loadURL(url: string, options?: { userAgent?: string; httpReferrer?: unknown }): Promise<void> {
    this.loads.push({ url, options });
    if (this.popup && !this.everLoaded && this.docs.some((doc) => doc.url.startsWith("http"))) this.opener = false;
    this.everLoaded = true;
    this.overriding = true;
    if (options?.userAgent) this.ua = options.userAgent;
    this.navigate(url, { initiator: false });
    return Promise.resolve();
  }

  /** A link click / `location.href =` / form submit (`method: "POST"`) from the page. */
  click(url: string, method: "GET" | "POST" = "GET") { this.navigate(url, { initiator: true, method }); this.flush(); }

  private flush() { while (this.deferred.length) this.deferred.shift()!(); }

  private emit(event: string, details: object): boolean {
    let prevented = false;
    const payload = { ...details, isMainFrame: true, isSameDocument: false, preventDefault: () => { prevented = true; } };
    for (const listener of this.listeners.get(event) ?? []) listener(payload);
    return prevented;
  }

  private navigate(start: string, opts: { initiator: boolean; method?: "GET" | "POST" }) {
    let url = start;
    let method = opts.method ?? "GET";
    const initiator = opts.initiator ? {} : undefined;
    this.emit("did-start-navigation", { url, initiator });
    if (opts.initiator && this.emit("will-navigate", { url, initiator })) return;
    while (this.redirects[url]) {
      const next = this.redirects[url]!;
      if (this.emit("will-redirect", { url: next, initiator })) return;
      url = next;
      method = "GET";
    }
    const headerUa = requestUserAgent({ url, resourceType: "mainFrame" }, identity) ?? this.ua;
    this.docs.push({ url, method, headerUa, jsUa: this.overriding ? this.ua : CHROME, opener: this.opener });
    this.url = url;
  }
}

function tab(redirects: Record<string, string> = {}): FakeContents {
  const contents = new FakeContents(redirects);
  attachSignInIdentity(contents, identity, { defer: contents.defer });
  return contents;
}

/** `window.open(url)` from a tab, wired as BrowserManager.wirePopup does. Returns before the first navigation runs. */
function popup(openUrl: string, redirects: Record<string, string> = {}, extra: Partial<PopupIdentityOptions> = {}): FakeContents {
  const contents = new FakeContents(redirects, true);
  attachSignInIdentity(contents, identity, {
    popup: { url: openUrl, referrer: { url: "https://slack.com/signin", policy: "strict-origin-when-cross-origin" }, ...extra },
    defer: contents.defer,
  });
  return contents;
}

const expectConsistent = (doc: Doc, ua: string) => {
  expect(doc.headerUa).toBe(ua);
  expect(doc.jsUa).toBe(ua);
};
const expectIdentity = (doc: Doc, who: BrowserIdentity[keyof BrowserIdentity]) => expectConsistent(doc, who);

describe("Google sign-in identity in Browser / Web App tabs", () => {
  test("typed / first load: accounts.google.com gets Electron's UA in HTTP and JS; Gmail keeps Chrome", () => {
    const signIn = tab();
    void signIn.loadURL("https://accounts.google.com/ServiceLogin?continue=https://mail.google.com/", { userAgent: userAgentForUrl("https://accounts.google.com/ServiceLogin", identity) });
    expectIdentity(signIn.last, SIGN_IN);
    const gmail = tab();
    void gmail.loadURL("https://mail.google.com/mail/u/0/", { userAgent: userAgentForUrl("https://mail.google.com/", identity) });
    expectIdentity(gmail.last, CHROME);
  });

  test("links between a site and accounts.google.com switch identity with HTTP and JS matching", () => {
    const contents = tab();
    void contents.loadURL("https://slack.com/signin", { userAgent: CHROME });
    expectIdentity(contents.last, CHROME);
    contents.click("https://accounts.google.com/o/oauth2/v2/auth?client_id=slack");
    expectIdentity(contents.last, SIGN_IN);
    contents.click("https://slack.com/after");
    expectIdentity(contents.last, CHROME);
    for (const url of ["https://google.com/", "https://mail.google.com/", "https://github.com/", "https://slack.com/"]) {
      contents.click(url);
      expectIdentity(contents.last, CHROME);
    }
    // Link navigations need no re-issue.
    expect(contents.loads).toHaveLength(1);
  });

  test("OAuth redirect: slack.com 302 to accounts.google.com is re-issued with Electron's UA (otherwise JS would keep Chrome)", () => {
    const contents = tab({
      "https://slack.com/oauth/google": "https://accounts.google.com/o/oauth2/v2/auth?client_id=slack&state=s",
    });
    void contents.loadURL("https://slack.com/signin", { userAgent: CHROME });
    contents.click("https://slack.com/oauth/google");
    expect(contents.loads[1]).toEqual({
      url: "https://accounts.google.com/o/oauth2/v2/auth?client_id=slack&state=s",
      options: { userAgent: SIGN_IN, httpReferrer: "https://slack.com/signin" },
    });
    expect(contents.last.url).toBe("https://accounts.google.com/o/oauth2/v2/auth?client_id=slack&state=s");
    expectIdentity(contents.last, SIGN_IN);
  });

  test("sign-in redirect back to the app (code + state kept) and on to Gmail returns to the Chrome UA", () => {
    const contents = tab({
      "https://accounts.google.com/signin/continue": "https://slack.com/oauth/callback?code=abc&state=s",
      "https://accounts.google.com/CheckCookie": "https://accounts.youtube.com/accounts/SetSID",
      "https://accounts.youtube.com/accounts/SetSID": "https://mail.google.com/mail/u/0/",
    });
    void contents.loadURL("https://accounts.google.com/v3/signin/identifier", { userAgent: SIGN_IN });
    contents.click("https://accounts.google.com/signin/continue");
    expect(contents.last.url).toBe("https://slack.com/oauth/callback?code=abc&state=s");
    expectIdentity(contents.last, CHROME);
    void contents.loadURL("https://accounts.google.com/v3/signin/identifier", { userAgent: SIGN_IN });
    contents.click("https://accounts.google.com/CheckCookie");
    expect(contents.last.url).toBe("https://mail.google.com/mail/u/0/");
    expectIdentity(contents.last, CHROME);
  });

  test("redirects that stay in one identity are not re-issued", () => {
    const contents = tab({
      "https://accounts.google.com/ServiceLogin": "https://accounts.google.com/v3/signin/identifier",
      "https://github.com/login/oauth": "https://github.com/login",
    });
    void contents.loadURL("https://slack.com/", { userAgent: CHROME });
    contents.click("https://accounts.google.com/ServiceLogin");
    contents.click("https://github.com/login/oauth");
    expect(contents.loads).toHaveLength(1);
    expectIdentity(contents.last, CHROME);
  });

  test("form POSTs across identities keep their POST body (SAML: accounts.google.com -> app)", () => {
    const contents = tab();
    void contents.loadURL("https://slack.com/sso", { userAgent: CHROME });
    contents.click("https://accounts.google.com/signin/v2/challenge", "POST");
    expect(contents.last.method).toBe("POST");
    expectIdentity(contents.last, SIGN_IN);
    contents.click("https://slack.com/sso/saml", "POST");
    expect(contents.last.method).toBe("POST");
    expectIdentity(contents.last, CHROME);
    expect(contents.loads).toHaveLength(1);
  });

  test("every committed tab document has matching HTTP and JS User-Agents", () => {
    const contents = tab({
      "https://slack.com/oauth/google": "https://accounts.google.com/o/oauth2/v2/auth",
      "https://accounts.google.com/approve": "https://slack.com/cb",
    });
    void contents.loadURL("https://slack.com/", { userAgent: CHROME });
    for (const url of ["https://slack.com/oauth/google", "https://accounts.google.com/approve", "https://mail.google.com/", "https://accounts.google.com/x", "https://github.com/"]) contents.click(url);
    for (const doc of contents.docs) expectConsistent(doc, userAgentForUrl(doc.url, identity));
  });
});

describe("Google sign-in identity in window.open OAuth popups", () => {
  test("window.open(accounts.google.com): first load re-issued with Electron's UA + the opener's referrer; opener kept", () => {
    const contents = popup("https://accounts.google.com/o/oauth2/v2/auth?redirect_uri=storagerelay://x");
    contents.click("https://accounts.google.com/o/oauth2/v2/auth?redirect_uri=storagerelay://x");
    expect(contents.loads).toEqual([{
      url: "https://accounts.google.com/o/oauth2/v2/auth?redirect_uri=storagerelay://x",
      options: { userAgent: SIGN_IN, httpReferrer: { url: "https://slack.com/signin", policy: "strict-origin-when-cross-origin" } },
    }]);
    expectIdentity(contents.last, SIGN_IN);
    expect(contents.last.opener).toBe(true);
  });

  test("Firebase signInWithPopup shape: app handler -> Google -> handler keeps the opener and matching UAs", () => {
    const handler = "https://app.firebaseapp.com/__/auth/handler?providerId=google.com";
    const contents = popup(handler, {
      "https://accounts.google.com/signin/oauth/consent": "https://app.firebaseapp.com/__/auth/handler?state=s&code=c",
    });
    contents.click(handler); // the popup's first load
    expectIdentity(contents.last, CHROME);
    contents.click("https://accounts.google.com/o/oauth2/auth?client_id=firebase"); // handler's `location =`
    expectIdentity(contents.last, SIGN_IN);
    contents.click("https://accounts.google.com/signin/oauth/consent"); // Google redirects back to the handler
    expect(contents.last.url).toBe("https://app.firebaseapp.com/__/auth/handler?state=s&code=c");
    expectIdentity(contents.last, CHROME);
    for (const doc of contents.docs) expect(doc.opener).toBe(true);
  });

  test("window.open(app) 302 to accounts.google.com: both hops consistent, opener kept", () => {
    const contents = popup("https://slack.com/oauth/google", { "https://slack.com/oauth/google": "https://accounts.google.com/o/oauth2/v2/auth" });
    contents.click("https://slack.com/oauth/google");
    expect(contents.last.url).toBe("https://accounts.google.com/o/oauth2/v2/auth");
    expectIdentity(contents.last, SIGN_IN);
    expect(contents.last.opener).toBe(true);
  });

  test("blank popup that a script points at accounts.google.com is re-issued; a blank popup a form POSTs into keeps the POST", () => {
    const google = popup("about:blank");
    google.click("https://accounts.google.com/signin");
    expectIdentity(google.last, SIGN_IN);
    expect(google.last.opener).toBe(true);

    const saml = popup("");
    saml.click("https://slack.com/sso/saml", "POST");
    expect(saml.loads).toHaveLength(0);
    expect(saml.last.method).toBe("POST");
    expectIdentity(saml.last, CHROME);
  });

  test("a popup opened by a form POST is not re-issued unless it must switch to the sign-in identity", () => {
    const contents = popup("https://pay.example.com/3ds", {}, { hasPostBody: true });
    contents.click("https://pay.example.com/3ds", "POST");
    expect(contents.loads).toHaveLength(0);
    expect(contents.last.method).toBe("POST");
    expectIdentity(contents.last, CHROME);
  });

  test("without Helm's popup wiring the sign-in popup would contradict itself (regression guard for the model)", () => {
    const contents = new FakeContents({}, true);
    attachSignInIdentity(contents, identity, { defer: contents.defer }); // wired like a tab: no first-load re-issue
    contents.click("https://accounts.google.com/o/oauth2/v2/auth");
    expect(contents.last.headerUa).toBe(SIGN_IN);
    expect(contents.last.jsUa).toBe(CHROME); // header/JS mismatch: exactly what Google rejects
  });

  test("non-Google OAuth popups keep the Chrome UA", () => {
    for (const url of ["https://github.com/login/oauth/authorize", "https://slack.com/oauth/v2/authorize", "https://login.microsoftonline.com/common/oauth2/v2.0/authorize"]) {
      const contents = popup(url);
      contents.click(url);
      expectIdentity(contents.last, CHROME);
      expect(contents.last.opener).toBe(true);
    }
  });
});

describe("Google sign-in identity wiring", () => {
  const read = (file: string) => readFileSync(join(import.meta.dir, "../../electron", file), "utf8");

  test("BrowserManager pins main-frame UAs by URL, never spoofs client hints, and wires tabs + popups (recursively)", () => {
    const src = read("browser-manager.ts");
    expect(src).toContain("const userAgent = requestUserAgent(details, this.identity);");
    expect(src).not.toMatch(/Google Chrome";v=/); // no brand spoof
    expect(src).not.toMatch(/["']sec-ch-ua/i); // no client-hint header rewrites
    expect(src).toContain("attachSignInIdentity(contents, this.identity);");
    expect(src).toContain('contents.on("did-create-window", (child, details) => this.wirePopup(child, details, tab));');
    expect(src).toMatch(/attachSignInIdentity\(contents, this\.identity, \{\s*popup: \{ url: details\.url, referrer: details\.referrer, hasPostBody: !!details\.postBody \},/);
    expect(src).toContain('contents.on("did-create-window", (grandchild, grandDetails) => this.wirePopup(grandchild, grandDetails, sourceTab));');
    // Tabs are always loaded with an explicit UA, so `setUserAgent` reaches their documents.
    expect(src).toContain("view.webContents.loadURL(url, { userAgent: userAgentForUrl(url, this.identity) })");
    expect(src).toContain("contents.loadURL(url, { userAgent: userAgentForUrl(url, this.identity) })");
    expect(src).not.toMatch(/\.loadURL\(url\)\./);
  });

  test("main.ts hands BrowserManager the native UA before scrubbing the fallback", () => {
    const src = read("main.ts");
    const capture = src.indexOf("const nativeUserAgent = app.userAgentFallback;");
    const scrub = src.indexOf("app.userAgentFallback = scrubUserAgent(nativeUserAgent);");
    expect(capture).toBeGreaterThan(-1);
    expect(scrub).toBeGreaterThan(capture);
    expect(src).toMatch(/new BrowserManager\(mainWindow, \{[\s\S]*nativeUserAgent,[\s\S]*\}\);/);
  });

  test("the notification bridge stays out of Google sign-in pages", () => {
    expect(read("tab-preload.ts")).toContain("accounts\\.google\\.com");
  });
});
