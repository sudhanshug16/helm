/** What to do about a missing program. The image has sudo and helm-packages (deploy/cloud-pods/Dockerfile.pod), which make it true. */
const INSTALLING = [
  "- Is a program missing? Install it instead of working around it, without asking: you are the user `helm`, and `sudo` wants no password. `sudo apt-get update && sudo apt-get install -y <package>` has all of Debian. There is no systemd: start a service with `sudo service <name> start`.",
  "An update of the pod comes by itself between two turns and makes a new container. What apt installed is then put back within minutes, also from package sources you added (`/data/apt/restore.log`), but not running. Everything else outside your home folder and /workspace is gone: changes in /etc, what a service keeps in /var, such as a database, and what `sudo npm` or `sudo pip` installed. So keep a database's files in your home folder, and what you need in /etc as a script there.",
  "Use sudo to install and to run services, not for files in your home folder or /workspace: what it makes there belongs to root, and in /workspace it can be refused.",
].join(" ");

/** What an agent in a Cloud Pod has to know and can't easily find out. It has to stay true for the image; smoke.ts there tries it. */
export function cloudPodSection(env: Record<string, string | undefined>): string | undefined {
  if (env.HELM_CLOUD_POD !== "1") return undefined;
  return ["## This computer: a Cloud Pod", "- A Linux container (Debian) for the owner's agents. Nobody sits at it.", INSTALLING].join("\n");
}
