const privateHost = (host: string) => {
  if (host === "localhost" || host === "[::1]") return true;
  const parts = host.split(".");
  if (parts.length !== 4 || parts.some((part) => !/^\d{1,3}$/.test(part) || Number(part) > 255)) return false;
  const [first, second = 0] = parts.map(Number);
  return first === 10 || first === 127 || (first === 192 && second === 168) ||
    (first === 172 && second >= 16 && second <= 31) || (first === 100 && second >= 64 && second <= 127);
};

export interface PodSettings {
  url: string;
  token: string;
}

export function podSettings(value: string, secret: string): PodSettings {
  const input = value.trim();
  const token = secret.trim();
  const url = new URL(/^https?:\/\//i.test(input) ? input : `http://${input}`);
  const cleanPath = url.pathname.replace(/\/+$/, "");
  const allowedPath = cleanPath === "" || cleanPath === "/pods/me";
  if ((url.protocol !== "https:" && !(url.protocol === "http:" && privateHost(url.hostname))) ||
      url.username || url.password || url.search || url.hash || !allowedPath) {
    throw new Error("Enter a pod origin using HTTPS (or /pods/me Hub Cloud Pod URL) or a private LAN/Tailscale IP");
  }
  if (!token || /\s/.test(token)) throw new Error("Enter a valid pod access token");
  return { url: `${url.origin}${cleanPath}`, token };
}

export const podRoutes = {
  rpc: "/api/rpc",
  stream: "/ws",
  androidEvents: "/api/events/android",
  androidCommands: "/api/events/android/commands",
} as const;

export function streamUrl(settings: PodSettings): string {
  return `${settings.url.replace(/^http/, "ws")}${podRoutes.stream}`;
}
