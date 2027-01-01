import { readFileSync } from "node:fs";

/** What to do about a missing program. Nothing else here depends on the pod having no root. */
const INSTALLING = [
  "- Is a program missing? Install it instead of working around it, without asking. There is no root and no apt here, so it goes into your home folder, where it also survives updates of the pod: `uv tool install <package>` for Python's, `npm install -g <package>` for Node's, `npm install -g bun` for Bun.",
  "Anything else, such as Go, PostgreSQL, ffmpeg, pandoc or a C++ compiler, comes from conda-forge. Once: `curl -fsSL -o ~/.local/bin/micromamba https://github.com/mamba-org/micromamba-releases/releases/latest/download/micromamba-linux-$(uname -m | sed s/x86_64/64/) && chmod +x ~/.local/bin/micromamba`. Then `micromamba create -y -p ~/.local/env/<name> -c conda-forge <packages>` (to build native modules: cxx-compiler binutils make python), and run things with `micromamba run -p ~/.local/env/<name> <command>`, or link them from its bin folder into ~/.local/bin.",
].join(" ");

/** The container's own limits, which most programs don't see: they see the machine it shares with others. */
function limits(): string {
  const read = (file: string) => {
    try {
      return readFileSync(`/sys/fs/cgroup/${file}`, "utf8").trim();
    } catch {
      return "";
    }
  };
  const [quota, period] = read("cpu.max").split(" ").map(Number);
  const memory = Number(read("memory.max"));
  return [quota && period && `${Math.round((quota / period) * 10) / 10} CPUs`, memory && `${Math.round(memory / 1024 ** 3)} GB of memory`].filter(Boolean).join(" and ") || "a part of its machine";
}

/**
 * What an agent in a Cloud Pod has to know and can't easily find out. It has to stay true for the image: when you change
 * deploy/cloud-pods/Dockerfile.pod or how a pod runs, change this too. smoke.ts there tries what this promises.
 */
export function cloudPodSection(env: Record<string, string | undefined>): string | undefined {
  if (env.HELM_CLOUD_POD !== "1") return undefined;
  return [
    "## This computer: a Cloud Pod",
    `- A Linux container (Debian, ${process.arch}) for the owner's agents. Nobody sits at it. Everything in it together, Helm and its browser too, gets ${limits()}. \`nproc\` is right about that, but \`free\` shows the whole machine: read memory.current and memory.max in /sys/fs/cgroup. What ends with "Killed" or exit code 137 needed too much memory: run it again with fewer workers.`,
    "- Installed: git (it knows the owner's name), gh, Python 3 with venv and openpyxl, uv, Node with npm and pnpm, make, sqlite3, jq, rg, fd, ImageMagick, pdftotext, pdftoppm and Chromium.",
    INSTALLING,
    "- Clone repositories into ~/Code, and make your changes in a `git worktree` of their own: other chats may be at work in the same repository. /workspace is a slow network disk, synced to the owner's other computers, for finished files. ~/Code is only here, so push what has to go on elsewhere.",
    "- Start a server with `setsid -f <command> >server.log 2>&1 </dev/null`, then check that it answers. As a background command of your shell tool it keeps this chat busy after your answer. Other chats use the same ports, and nobody outside the pod can open them. Stop it when you are done.",
    "- A restart or an update of the pod ends every program, and only your home folder and /workspace stay. Start your server again if it is gone.",
    "- For a project's own browser tests, other window sizes or a page's console use Playwright with `channel: \"chrome\"`: that is the installed Chromium, with nothing to download. Its sandbox works, so never turn it off.",
  ].join("\n");
}
