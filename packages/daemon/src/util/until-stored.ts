import { errorMessage, type Logger } from "./log";

const AGAIN_MS = 1000;

/**
 * Does `write` now, and as long as it fails again every second while `goesOn`. For what has to be stored sooner or later, such as that a run
 * is over: with a full disk every write fails, and helmd lives on, so nothing else would ever put it right. Never throws.
 */
export async function untilStored(write: () => void, goesOn: () => boolean, logger?: Logger): Promise<void> {
  for (let said = false; ; said = true) {
    try {
      return write();
    } catch (e) {
      if (!said) logger?.warn("could not be stored yet", { error: errorMessage(e) });
    }
    await Bun.sleep(AGAIN_MS);
    if (!goesOn()) return;
  }
}
