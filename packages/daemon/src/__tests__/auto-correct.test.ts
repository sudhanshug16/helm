import { expect, test } from "bun:test";
import { HelmCore } from "@helm/core";
import { AutoCorrector } from "../events/auto-correct";
import { seedConnector } from "../events/connectors/config";
import { SecretStore } from "../secrets";
import { silentLogger } from "../util/log";

test("auto-correction reconnects eligible Slack only after the age and cooldown windows", async () => {
  let now = Date.now();
  const core = new HelmCore({ clock: () => new Date(now) });
  const secrets = new SecretStore(undefined, {});
  seedConnector(core, "slack", { socketMode: true, appToken: "secret:app", botToken: "secret:bot" });
  const connector = core.events.getConnectorByKind("slack", "Slack")!;
  let reloads = 0;
  const corrector = new AutoCorrector({
    core, secrets, logger: silentLogger,
    leads: () => true,
    slackConnector: () => core.events.getConnector(connector.id),
    reloadSlack: async () => { reloads++; },
  });
  try {
    corrector.start();
    await corrector.runCheck();

    secrets.set("app", "valid-app");
    now += 120_001;
    await corrector.runCheck();
    expect(reloads).toBe(0);
    secrets.set("bot", "valid-bot");
    core.setConnectorStatus(connector.id, "error");
    now += 119_999;
    await corrector.runCheck();
    expect(reloads).toBe(0);
    now += 1;
    await corrector.runCheck();
    expect(reloads).toBe(1);
    now += 599_999;
    await corrector.runCheck();
    expect(reloads).toBe(1);
    now += 1;
    await corrector.runCheck();
    expect(reloads).toBe(2);
  } finally {
    corrector.stop();
    core.close();
  }
});
