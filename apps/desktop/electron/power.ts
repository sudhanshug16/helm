/**
 * Tells helmd that this computer goes to sleep or woke up. On sleep, helmd says so to the other computers, which go on
 * with its chats at once; without this they would first have to miss it for a while. Nothing here holds up the sleep.
 */
interface PowerEvents { on(event: "suspend" | "resume", listener: () => void): unknown }

const WOKE_TRIES = 10;

/** `tell` resolves to undefined, or throws, when helmd did not take it. */
export function watchPower(power: PowerEvents, tell: (method: "power.sleeping" | "power.woke") => Promise<unknown>, retryMs = 1000): void {
  let sleeps = 0;
  let sleeping: Promise<unknown> = Promise.resolve();
  const say = (method: "power.sleeping" | "power.woke") => tell(method).catch(() => undefined);
  power.on("suspend", () => { sleeps++; sleeping = say("power.sleeping"); });
  power.on("resume", () => {
    const sleep = sleeps;
    void (async () => {
      // The two must not overtake each other: helmd holds its agents still from the first until the second.
      await sleeping;
      for (let i = 0; i < WOKE_TRIES && sleep === sleeps; i++) {
        if (await say("power.woke")) return;
        await new Promise((done) => setTimeout(done, retryMs));
      }
    })();
  });
}
