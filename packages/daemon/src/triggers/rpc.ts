import { DaemonSystemMethods } from "@helm/protocol";
import { system } from "../rpc/method";

export const TriggerMethods = {
  "triggers.list": system(DaemonSystemMethods["triggers.list"], (_p, d) => ({ items: d.triggers.list() })),
  "triggers.save": system(DaemonSystemMethods["triggers.save"], (p, d) => ({ item: d.triggers.save(p) })),
  "triggers.delete": system(DaemonSystemMethods["triggers.delete"], (p, d) => {
    d.triggers.remove(p.id);
    return { ok: true as const };
  }),
  "triggers.runNow": system(DaemonSystemMethods["triggers.runNow"], (p, d) => d.triggers.runNow(p.id)),
};
