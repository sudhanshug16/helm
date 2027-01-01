import { readFileSync } from "node:fs";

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
  return [quota && period && `${Math.round((quota / period) * 10) / 10} CPUs`, memory && `${Math.round((memory / 1024 ** 3) * 10) / 10} GB of memory`].filter(Boolean).join(" and ") || "a part of its machine";
}

/**
 * What an agent in a Cloud Pod has to know and can't easily find out. It has to stay true for the image: when you change
 * deploy/cloud-pods/Dockerfile.pod or how a pod runs, change this too. smoke.ts there tries what this promises.
 */
export function cloudPodSection(env: Record<string, string | undefined>): string | undefined {
  if (env.HELM_CLOUD_POD !== "1") return undefined;
  return [
    "## This computer: a Cloud Pod",
    `- A Linux container (Debian, ${process.arch}) for the owner's agents. Nobody sits at it. Everything in it together, Helm and its browser too, gets ${limits()}. \`nproc\` is right about that, but \`free\` shows the whole machine: read memory.current and memory.max in /sys/fs/cgroup. When something ends with "Killed" or exit code 137, all that memory was taken: run it again with fewer workers.`,
    "- Installed: git (it knows the owner's name), gh, Python 3 with venv and openpyxl, uv, Node with npm and pnpm, make, sqlite3, jq, rg, fd, ImageMagick, pdftotext, pdftoppm and Chromium.",
    "- Is a program missing? Install it instead of working around it, without asking. You are the user `helm`, and `sudo` wants no password: `sudo apt-get update && sudo apt-get install -y <package>` has all of Debian, such as build-essential, ffmpeg, golang, pandoc or postgresql. For what is not there or too old use `uv tool install <package>` for Python's programs and `npm install -g <package>` for Node's and for Bun (`bun`), both without sudo. Use sudo to install and to run services, not for files in your home folder or /workspace: what it makes there belongs to root, and in /workspace it can be refused.",
    "- A restart ends every program you started. An update of the pod, which comes by itself when no agent is at work, also makes a new container: only your home folder and /workspace stay. What apt installed is put back within minutes (`/data/apt/restore.log`), also from package sources you added. Changes in /etc, what a service keeps in /var, such as a database, and what `sudo npm` or `sudo pip` installed are gone. So run a database as yourself, with its files in your home folder, which a service's own user can't open: PostgreSQL's `initdb` and `postgres` are in /usr/lib/postgresql/*/bin, and `postgres` needs `-k /tmp`. Keep what you need in /etc as a script at home.",
    "- There is no systemd: start a service with `sudo service <name> start`, and your own server with `setsid -f <command> >server.log 2>&1 </dev/null`. Then check that it answers. As a background command of your shell tool it can keep this chat at work after your answer, and the pod from being updated, and with only `&` or `nohup` it can end with your command. Other chats use the same ports, and nobody outside the pod can open them. Stop it when you are done, and start it again when it is gone and you need it.",
    "- Docker and Podman can't run in here, also when they are installed. Install what a compose file or a Dockerfile has, and run it directly.",
    "- Clone repositories into ~/Code, and make your changes in a `git worktree` of their own: other chats may be at work in the same repository. /workspace is for finished files: it is synced to the owner's other computers, and can be a slow network disk. ~/Code is only here, so push what has to go on elsewhere.",
    "- For a project's own browser tests, other window sizes or a page's console use Playwright with `channel: \"chrome\"`: that is the installed Chromium, with nothing to download. Its sandbox works, so never turn it off.",
  ].join("\n");
}
