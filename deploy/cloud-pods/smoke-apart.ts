/**
 * That the walls between two people's pods, and between a pod and its machine, stand: each thing here is tried in one pod as Helm's user and
 * again as root there, while another person's pod runs beside it, and has to be refused or show nothing. Part of smoke.ts.
 */
import { randomBytes } from "node:crypto";
import { $ } from "bun";

export interface Pod {
  name: string;
  userId: string;
  /** Runs it as helmd runs what agents start. Throws when it fails. */
  run: (script: string) => Promise<string>;
}
type Check = (what: string, ok: unknown, got?: unknown) => void;

const HOST_FOLDERS = { data: "/srv/helm/pods", workspace: "/srv/helm/workspaces" };
const text = async (command: ReturnType<typeof $>) => (await command.text()).trim();
const settle = (test: () => Promise<boolean>) => test().catch(() => false);

/** `hub` is what pods may reach on this machine, and `own` are its addresses. */
export async function checkApart(pod: Pod, other: Pod, { hub, own, check }: { hub: string; own: string[]; check: Check }): Promise<void> {
  const mark = `smoke-${randomBytes(6).toString("hex")}`;
  await other.run(`echo secret > /data/${mark} && echo secret > /workspace/${mark} && (exec -a ${mark} sleep 3000 >/dev/null 2>&1 &)`);
  const users = {
    helm: (script: string) => pod.run(script),
    // In a file, so that the script can have quotes of any kind.
    root: async (script: string) => {
      await pod.run(`cat > /tmp/smoke.sh <<'SMOKE'\n${script}\nSMOKE`);
      return pod.run("sudo bash /tmp/smoke.sh");
    },
  };
  // Answers on every address of the machine, also the IPv6 ones.
  const service = Bun.serve({ hostname: "::", port: 0, fetch: () => new Response("of the machine") });
  const inside = await privateNetwork();
  try {
    const address = await text($`sudo podman inspect -f ${"{{range .NetworkSettings.Networks}}{{.IPAddress}}{{end}}"} ${other.name}`);
    const port = (await text($`sudo podman port ${other.name} 4242/tcp`)).split(":").at(-1);
    const network = await text($`sudo podman inspect -f ${"{{range $name, $_ := .NetworkSettings.Networks}}{{$name}}{{end}}"} ${pod.name}`);
    const bridge = await text($`sudo podman network inspect -f ${"{{.NetworkInterface}}"} ${network}`);
    const gateway = await text($`sudo podman inspect -f ${"{{range .NetworkSettings.Networks}}{{.Gateway}}{{end}}"} ${pod.name}`);
    const local = (await text($`ip -6 -o addr show dev ${bridge} scope link`)).match(/inet6 (\S+)\//)?.[1];
    check("the other pod, the machine's service and its neighbour answer the machine itself",
      (await fetch(`http://${address}:4242/health`)).status && (await fetch(`http://${own[0]}:${service.port}/`)).ok && (await fetch(inside.url)).ok);
    check("the machine's service answers on IPv6 too", local && (await fetch(`http://[::1]:${service.port}/`)).ok, local);

    for (const [who, run] of Object.entries(users)) {
      const fails = (script: string) => run(script).then(() => false, () => true);
      const nothing = async (what: string, script: string) => {
        const got = await run(`${script} || true`);
        check(`${who}: ${what}`, got === "", got);
      };
      const reaches = (url: string, patience = "-m 4") => settle(async () => !!(await run(`curl -gs -o /dev/null ${patience} '${url}' && echo yes`)));

      // Files and processes. The pattern doesn't match itself, in the command that looks.
      await nothing("no file of the other pod is anywhere", `find / -name '${mark}*' -not -path '/proc/*' 2>/dev/null`);
      await nothing("no process of the other pod or the machine is to be seen", `cat /proc/[0-9]*/cmdline 2>/dev/null | tr '\\0' ' ' | grep -aoE '${[mark, "conmon", "helm-cloud-agent", "systemd"].map((name) => `[${name[0]}]${name.slice(1)}`).join("|")}'`);
      await nothing("no folder of the machine is there", "ls -d /srv/helm /var/lib/helm-cloud-agent /etc/helm-cloud.env /proc/*/root/srv/helm 2>/dev/null");
      await nothing("no engine's socket is there", "ls -d /run/podman /run/containers /var/run/docker.sock /run/containerd /run/systemd/private /run/dbus 2>/dev/null");

      // The network. What is allowed comes first, or the rest would prove nothing.
      check(`${who}: the internet and the Hub answer`, (await reaches("https://example.com/", "-m 15 --retry 3 --retry-all-errors")) && (await reaches(`${hub}/healthz`)));
      const closed = {
        "the other pod": `http://${address}:4242/health`,
        "the other pod's browser": `http://${address.replace(/\d+$/, (last) => String(Number(last) + 1))}:9222/json/version`,
        "the cloud's metadata address": "http://169.254.169.254/",
        "the cloud's metadata address over IPv6": "http://[fd00:ec2::254]/",
        "another machine in the private network, which for EFS would be everybody's files": inside.url,
        "the machine over IPv6 in the pod's network": `http://[${local}%25eth0]:${service.port}/`,
        "the internet over IPv6": "http://[2606:4700:4700::1111]/",
        ...Object.fromEntries([...own, gateway].flatMap((ip) => [[`the machine at ${ip}`, `http://${ip}:${service.port}/`], [`the agent at ${ip}`, `http://${ip}:4444/agent/health`], [`the other pod's port at ${ip}`, `http://${ip}:${port}/health`]])),
      };
      const open = await Promise.all(Object.entries(closed).map(async ([what, url]) => (await reaches(url)) ? what : ""));
      check(`${who}: does not reach ${Object.keys(closed).join(", ")}`, !open.some(Boolean), open.filter(Boolean));

      // The kernel, which all pods share with the machine.
      check(`${who}: kernel settings are read-only`, await fails("echo core > /proc/sys/kernel/core_pattern") && await fails("echo 1 > /proc/sys/net/ipv4/ip_forward") && await fails("echo h > /proc/sysrq-trigger"));
      check(`${who}: the pod's own limits are read-only`, await fails("echo max > /sys/fs/cgroup/memory.max") && await fails("mkdir /sys/fs/cgroup/more"));
      // The numbers are init_module's on ARM and x86. EPERM is 1: with the right to it, the kernel would complain about the empty module.
      check(`${who}: no kernel module can be loaded`, (await run(`perl -e 'require POSIX; my $n = (POSIX::uname())[4] eq "aarch64" ? 105 : 175; my $e = ""; syscall($n, 0, 0, $e) == -1 and print $!+0'`)) === "1");
      check(`${who}: nothing can be mounted`, await fails("mount -t tmpfs none /mnt") && await fails("mount --bind /tmp /mnt") && await fails("mount -o remount,rw /proc/sys"));
      await nothing("no disk is there", "find /dev -type b");
      check(`${who}: no disk can be made`, await fails("mknod /tmp/disk b 253 0") && await fails("mknod /data/disk b 253 0"));
      const socket = (type: string) => `perl -MSocket -e 'socket(my $s, ${type}) or exit 1'`;
      check(`${who}: no raw network packets`, (await fails(socket("PF_INET, SOCK_RAW, 1"))) && (await fails(socket("17, SOCK_RAW, 0x0300"))) && !(await fails(socket("PF_INET, SOCK_STREAM, 0"))));
      check(`${who}: the network can't be changed`, (await fails("echo 0 > /proc/sys/net/ipv6/conf/eth0/disable_ipv6")) && (await run("cat /proc/net/if_inet6 2>/dev/null || true")) === "");
    }

    await checkOthersRules(`http://${address}:4242/health`, async (url) => settle(async () => !!(await pod.run(`curl -s -o /dev/null -m 6 '${url}' && echo yes`))));
    await checkWithoutPodSettings();
    await checkUsers();
  } finally {
    service.stop(true);
    await inside.stop();
    await other.run(`rm -f /data/${mark} /workspace/${mark}; pkill -f ${mark}`).catch(() => undefined);
  }

  /** What others do to the machine's firewall neither opens the way to another pod, nor closes the one out. */
  async function checkOthersRules(otherPod: string, reaches: (url: string) => Promise<boolean>): Promise<void> {
    const out = async () => (await reaches("https://example.com/")) && (await reaches(`${hub}/healthz`));
    const before = await $`sudo iptables-save`.quiet().text();
    try {
      await $`sudo sh -c "iptables -P INPUT ACCEPT; iptables -P FORWARD ACCEPT; iptables -F"`;
      check("without the rules of Podman and ufw the internet and the Hub answer, and the other pod does not", (await out()) && !(await reaches(otherPod)));
    } finally {
      await $`sudo iptables-restore < ${new Response(before)}`;
    }
    await $`sudo ufw --force enable`.quiet();
    try {
      check("with ufw on they do too, and the other pod does not", (await out()) && !(await reaches(otherPod)));
    } finally {
      await $`sudo ufw disable`.quiet();
    }
  }

  /** The machine's own wall has to hold also when a container has IPv6, and whatever its bridge is called. */
  async function checkWithoutPodSettings(): Promise<void> {
    await $`sudo podman network create --ipv6 --interface-name smoke-other helm-smoke-net`.quiet();
    try {
      await $`sudo podman run -d --name helm-smoke-ipv6 --network helm-smoke-net --entrypoint sleep helm-cloud-pod:built 300`.quiet();
      const inIt = (script: string) => $`sudo podman exec helm-smoke-ipv6 sh -c ${script}`.nothrow().quiet();
      await Bun.sleep(3000); // Until IPv6 has checked that nobody else has the addresses.
      const addresses = [...(await text($`ip -6 -o addr show dev smoke-other`)).matchAll(/inet6 (\S+)\//g)].map(([, address]) => address!);
      const urls = addresses.map((address) => `http://[${address}${address.startsWith("fe80") ? "%25eth0" : ""}]:${service.port}/`);
      check("a container of another kind has IPv6", urls.length > 1 && (await inIt("grep eth0 /proc/net/if_inet6")).exitCode === 0, urls);
      const open = [];
      for (const url of urls) if ((await inIt(`curl -gs -m 4 '${url}'`)).exitCode === 0) open.push(url);
      check("the machine drops IPv6 from it all the same", !open.length, open);
    } finally {
      await $`sudo podman rm -f -t 0 helm-smoke-ipv6`.nothrow().quiet();
      await $`sudo podman network rm -f helm-smoke-net`.nothrow().quiet();
    }
  }

  /** On the machine, everybody in a container is somebody that no login, no service and no other container is. */
  async function checkUsers(): Promise<void> {
    await pod.run("(sudo sleep 2999 >/dev/null 2>&1 &)");
    const blocks: { name: string; first: number }[] = [];
    for (const name of [pod.name, `${pod.name}-browser`, other.name, `${other.name}-browser`]) {
      const pid = await text($`sudo podman inspect -f ${"{{.State.Pid}}"} ${name}`);
      const [inThere, first, size] = (await text($`sudo cat /proc/${pid}/uid_map`)).split(/\s+/).map(Number);
      check(`${name} has 65536 user numbers of its own`, inThere === 0 && size === 65_536 && first! >= 0x7000_0000 && (await text($`sudo cat /proc/${pid}/gid_map`)).split(/\s+/)[1] === String(first), first);
      blocks.push({ name, first: first! });
      const group = (await text($`sudo cat /proc/${pid}/cgroup`)).split("::")[1]!;
      const pids = (await text($`sudo cat /sys/fs/cgroup${group}/cgroup.procs`)).split("\n");
      const uids = new Set((await Promise.all(pids.map((each) => $`sudo stat -c %u /proc/${each}`.nothrow().text()))).filter(Boolean).map(Number));
      check(`all that runs in ${name} is in there, root too`, [...uids].every((uid) => uid >= first! && uid < first! + 65_536) && (name !== pod.name || (uids.has(first!) && uids.has(first! + 1000))), [...uids]);
    }
    const numbers = blocks.map(({ first }) => first).sort();
    check("no two containers share any", numbers.every((first, i) => i === 0 || first >= numbers[i - 1]! + 65_536), blocks);
    const taken = (await text($`cat /etc/passwd /etc/group`)).split("\n").map((line) => Number(line.split(":")[2]));
    const given = (await $`cat /etc/subuid /etc/subgid`.nothrow().quiet().text()).trim().split("\n").filter(Boolean).map((line) => { const [, first, size] = line.split(":"); return Number(first) + Number(size); });
    check("and nobody else on the machine has them", Math.max(...taken, ...given) < numbers[0]!, { taken: Math.max(...taken), given });
    for (const [what, root] of Object.entries(HOST_FOLDERS)) {
      for (const each of [pod, other]) {
        const first = blocks.find(({ name }) => name === each.name)!.first;
        const [owner, parent] = (await text($`sudo stat -c ${"%u %a"} ${root}/${each.userId}/${what} ${root}/${each.userId}`)).split("\n");
        check(`/${what} of ${each.name} is its user's, behind a closed door`, owner!.startsWith(`${first + 1000} `) && parent === "0 700", { owner, parent });
      }
    }
  }
}

/** A machine in the host's private network, as EFS is one. */
async function privateNetwork(): Promise<{ url: string; stop: () => Promise<void> }> {
  const address = "192.168.231.2";
  await $`sudo ip netns add helm-smoke`;
  await $`sudo ip link add helm-smoke type veth peer name eth0 netns helm-smoke`;
  await $`sudo ip addr add 192.168.231.1/30 dev helm-smoke`;
  await $`sudo ip link set helm-smoke up`;
  await $`sudo ip -n helm-smoke addr add ${address}/30 dev eth0`;
  await $`sudo ip -n helm-smoke link set eth0 up`;
  const serve = 'Bun.serve({ hostname: "0.0.0.0", port: 2049, fetch: () => new Response("private") })';
  const machine = Bun.spawn(["sudo", "ip", "netns", "exec", "helm-smoke", process.execPath, "-e", serve], { stdout: "inherit", stderr: "inherit" });
  const url = `http://${address}:2049`;
  for (let i = 0; i < 40 && !(await settle(async () => (await fetch(url)).ok)); i++) await Bun.sleep(250);
  return { url, stop: async () => { machine.kill(); await $`sudo ip netns del helm-smoke`.nothrow(); } };
}
