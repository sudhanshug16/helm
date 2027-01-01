import { DaemonSystemMethods } from "@helm/protocol";
import { system } from "../rpc/method";
import { draftScheduleFromWords } from "./draft";

export const TriggerMethods = {
  "triggers.list": system(DaemonSystemMethods["triggers.list"], (_p, d) => ({ items: d.triggers.list() })),
  "triggers.draft": system(DaemonSystemMethods["triggers.draft"], async (p, d) => ({
    draft: await draftScheduleFromWords({ core: d.core, runtime: d.runtime }, p),
  })),
  "triggers.save": system(DaemonSystemMethods["triggers.save"], (p, d) => ({ item: d.triggers.save(p) })),
  "triggers.delete": system(DaemonSystemMethods["triggers.delete"], (p, d) => {
    d.triggers.remove(p.id);
    return { ok: true as const };
  }),
  "triggers.runNow": system(DaemonSystemMethods["triggers.runNow"], (p, d) => d.triggers.runNow(p.id)),
};
