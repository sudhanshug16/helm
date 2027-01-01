import { writeFileSync } from "node:fs";

/**
 * Short of memory, Linux kills the process with the highest score, mostly the largest. In a Cloud Pod helmd shares one limit with all that
 * agents start: this way a runaway build is killed, and not helmd with every chat in it. What `pid` starts later gets the same.
 */
export function killBeforeHelmd(pid: number | undefined): void {
  if (process.platform !== "linux" || !pid) return;
  try {
    writeFileSync(`/proc/${pid}/oom_score_adj`, "500");
  } catch {
    // It is gone already.
  }
}
