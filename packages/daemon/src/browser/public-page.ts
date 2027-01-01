import { BrowserError } from "./ardia-hub";

/**
 * The rule for signed-out public pages: they open in Blood Browser, a light browser in a container of its own, and in the
 * pod's Chromium only when Blood can't show them. Agents are told which browser it was and why.
 */

/** For agents, with every page that opens in Blood. */
export const BLOOD_NOTE =
  "This tab is in Blood Browser: signed out, sharing no cookies with any other tab, and gone when it closes. Its encryption is unaudited, so never type a password or secret here. Pass this tabId to act in it.";

/** What Blood says about the page it has open. */
export interface PageFacts {
  loaded: boolean;
  /** HTTP status of the page, 0 when unknown. */
  status: number;
  title: string;
  /** How much text can be read. */
  text: number;
  /** Something to look at other than text: an image, drawing or frame. */
  picture: boolean;
  /** Audio or video that is more than decoration. Blood plays neither. */
  media: boolean;
  /** A check that the visitor is a person. */
  challenge: boolean;
}

export const PAGE_FACTS_SCRIPT = `(() => {
  const all = (selector) => [...document.querySelectorAll(selector)];
  return {
    loaded: document.readyState === 'complete',
    status: performance.getEntriesByType('navigation')[0]?.responseStatus ?? 0,
    title: document.title,
    text: (document.body?.innerText ?? '').trim().length,
    picture: all('img, svg, canvas, iframe, object, embed').some((el) => el.getBoundingClientRect().width > 20),
    media: all('video, audio').some((el) => !(el.autoplay && el.muted)),
    challenge: all('iframe').some((el) => /captcha|challenges\\.cloudflare\\.com/i.test(el.src)),
  };
})()`;

const BLOCKED_STATUS = new Set([403, 429, 503]);
const BLOCKED_TITLE = /^(just a moment|attention required|access denied|verify(ing)? (that )?you are|are you (a )?(human|robot)|one more step)/i;
/** A page with a captcha and more text than this has the captcha in a form, not in the way. */
const CHALLENGE_TEXT = 600;

const isBlank = (page: PageFacts): boolean => page.text === 0 && !page.picture && !page.media;

/** Why Blood can't show this page, or undefined when it can. */
export function whyNotBlood(page: PageFacts): string | undefined {
  if (BLOCKED_STATUS.has(page.status)) return `the site refused it (HTTP ${page.status})`;
  if (BLOCKED_TITLE.test(page.title.trim()) || (page.challenge && page.text < CHALLENGE_TEXT)) return "the site asks for proof of a human visitor";
  if (isBlank(page)) return "the page stayed blank in it";
  if (page.media) return "the page has audio or video, which it can't play";
}

/** Waits until the page has loaded and shows something, at most `waitMs`, and then applies the rule. */
export async function checkInBlood(read: () => Promise<PageFacts>, waitMs = 8000): Promise<string | undefined> {
  const deadline = performance.now() + waitMs;
  for (;;) {
    const page = await read().catch((error) => {
      // A page on its way to another address can't be read for a moment. A closed tab never can again.
      if (error instanceof BrowserError || performance.now() >= deadline) throw error;
    });
    if (page && ((page.loaded && !isBlank(page)) || BLOCKED_STATUS.has(page.status) || performance.now() >= deadline)) return whyNotBlood(page);
    await Bun.sleep(200);
  }
}
