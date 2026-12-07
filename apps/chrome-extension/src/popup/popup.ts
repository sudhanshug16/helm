import { DEFAULT_POD_URL, type PopupRequest, type PopupResponse, type PopupStatus } from "../background/messages";

const endpoint = document.querySelector<HTMLInputElement>("#endpoint")!;
const token = document.querySelector<HTMLInputElement>("#token")!;
const form = document.querySelector<HTMLFormElement>("#pair")!;
const statusLabel = document.querySelector<HTMLElement>("#status")!;
const title = document.querySelector<HTMLElement>("#tab-title")!;
const notice = document.querySelector<HTMLElement>("#notice")!;
const list = document.querySelector<HTMLUListElement>("#delegated")!;
const toggle = document.querySelector<HTMLButtonElement>("#delegate")!;
const managed = document.querySelector<HTMLButtonElement>("#managed")!;
const stop = document.querySelector<HTMLButtonElement>("#stop")!;
const unpair = document.querySelector<HTMLButtonElement>("#unpair")!;

let current: chrome.tabs.Tab | undefined;
let status: PopupStatus | undefined;
let pending = false;
let lastError = "";

const labels = {
  unpaired: "Unpaired",
  connecting: "Connecting",
  connected: "Connected",
  disconnected: "Offline",
  rejected: "Pairing rejected",
};

async function send(request: PopupRequest): Promise<PopupResponse & { ok: true }> {
  const response: PopupResponse = await chrome.runtime.sendMessage(request);
  if (!response?.ok) throw new Error(response?.error ?? "Companion is unavailable");
  return response;
}

function showNotice() {
  notice.textContent = lastError || status?.error || "";
  notice.hidden = !notice.textContent;
}

function render(next: PopupStatus) {
  if (!status || document.activeElement !== endpoint && status.endpoint !== next.endpoint) {
    endpoint.value = next.endpoint;
  }
  status = next;
  statusLabel.dataset.state = next.state;
  statusLabel.textContent = labels[next.state];
  title.textContent = next.current?.title || next.current?.url || "No active web tab";
  toggle.textContent = next.current?.delegated ? "Revoke" : "Delegate to Helm";
  toggle.disabled = !next.current || !/^https?:/i.test(next.current.url);
  unpair.hidden = !next.paired;
  list.replaceChildren();
  for (const tab of next.delegated) {
    const row = document.createElement("li");
    const name = document.createElement("span");
    name.textContent = tab.title || tab.url;
    name.title = tab.url;
    const controls = document.createElement("div");
    controls.className = "row";
    const takeover = document.createElement("button");
    takeover.textContent = tab.paused ? "Resume" : "Take over";
    takeover.onclick = () => void run({ kind: "takeover", tabId: tab.tabId, active: !tab.paused });
    const revoke = document.createElement("button");
    revoke.textContent = "Revoke";
    revoke.onclick = () => void run({ kind: "revoke", tabId: tab.tabId });
    controls.append(takeover, revoke);
    row.append(name, controls);
    list.append(row);
  }
  if (!list.children.length) {
    const empty = document.createElement("li");
    empty.className = "empty";
    empty.textContent = "No tabs delegated";
    list.append(empty);
  }
  showNotice();
}

async function refresh() {
  [current] = await chrome.tabs.query({ active: true, currentWindow: true });
  const { status: next } = await send({ kind: "status", tabId: current?.id });
  if (next) render(next);
}

function fail(error: unknown) {
  lastError = error instanceof Error ? error.message : "Companion request failed";
  showNotice();
}

async function run(request: PopupRequest) {
  if (pending && request.kind !== "stop_all") return;
  if (request.kind !== "stop_all") pending = true;
  try {
    lastError = "";
    await send(request);
    if (request.kind === "pair") token.value = "";
    await refresh();
  } catch (error) {
    fail(error);
  } finally {
    if (request.kind !== "stop_all") pending = false;
  }
}

toggle.onclick = () => {
  if (current?.id !== undefined) {
    void run({ kind: status?.current?.delegated ? "revoke" : "delegate", tabId: current.id });
  }
};
managed.onclick = () => void run({ kind: "managed_tab", windowId: current?.windowId });
stop.onclick = () => void run({ kind: "stop_all" });
unpair.onclick = () => void run({ kind: "pair", settings: { podUrl: status?.endpoint ?? DEFAULT_POD_URL, token: "" } });
form.onsubmit = (event) => {
  event.preventDefault();
  void run({ kind: "pair", settings: { podUrl: endpoint.value, token: token.value } });
};
void refresh().catch(fail);
setInterval(() => { if (!pending) void refresh().catch(fail); }, 2_000);
