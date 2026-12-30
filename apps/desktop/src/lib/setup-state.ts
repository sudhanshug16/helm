/**
 * The one window the Helm app has: what is still missing before Helm runs in Ardia. The main process collects
 * {@link SetupFacts} (`electron/setup.ts`), {@link setupView} turns them into what the window says, and
 * `src/setup.tsx` only draws that.
 */
export type SetupPermission = "accessibility" | "screen" | "microphone";
export type SetupAction =
  | { type: "getArdia" } | { type: "addPlugin" } | { type: "openPlugins" } | { type: "openArdia" }
  | { type: "permission"; kind: SetupPermission } | { type: "skipPermissions" }
  | { type: "tryAgain" } | { type: "restartEngine" };

export interface EngineFacts {
  state: "starting" | "ready" | "failed";
  /** Why it failed. `refused`: helmd runs but not for this app. `noPages`: helmd runs but cannot serve Helm's pages. */
  reason?: "portTaken" | "stuck" | "missing" | "refused" | "noPages" | "stopped";
  port: number;
  /** The program that holds the port. */
  holder?: string;
}

export interface SetupFacts {
  platform: string;
  engine: EngineFacts;
  ardiaFound: boolean;
  ardiaRunning: boolean;
  /** `removed`: Helm had put the plugin there and it is gone. */
  plugin: "none" | "added" | "removed";
  /** Something went wrong while putting the plugin there. */
  pluginError?: string;
  /** The plugin talks to helmd right now. */
  connected: boolean;
  /** It has done so since it was put there. Closed later, Ardia simply isn't running. */
  turnedOn: boolean;
  /** macOS only. */
  permissions?: Record<SetupPermission, boolean>;
  permissionsSkipped: boolean;
}

export interface SetupButton { label: string; action: SetupAction }
export interface SetupStep {
  id: "ardia" | "add" | "enable" | "permissions";
  title: string;
  /** Exactly one step is `now` until everything is done. */
  state: "done" | "now" | "later";
  /** One line, only while the step is `now`. */
  text?: string;
  button?: SetupButton;
}
export interface SetupView {
  /** Shown instead of the steps: nothing else helps until this is solved. */
  problem?: { title: string; text: string; button: SetupButton };
  steps: SetupStep[];
  /** The rows of the permissions step. Empty where the system has none to give. */
  permissions: { kind: SetupPermission; title: string; text: string; granted: boolean }[];
  /** Shown beside the permissions while that step is `now`. */
  skip?: SetupButton;
  /** Everything needed is there. The window closes by itself, unless the person opened it to look. */
  done: boolean;
  open?: SetupButton;
}

/** What `window.helmSetup` offers the setup page, and all it can do. */
export interface HelmSetupBridge {
  get(): Promise<SetupView>;
  onChange(listener: (view: SetupView) => void): () => void;
  act(action: SetupAction): Promise<void>;
}

function problemOf({ state, reason, port, holder }: EngineFacts): SetupView["problem"] {
  if (state !== "failed") return undefined;
  const again: SetupButton = { label: "Try Again", action: { type: "tryAgain" } };
  switch (reason) {
    case "portTaken":
      return { title: "Helm can’t start", text: `${holder ?? "Another app"} is using port ${port}. Quit it, then try again.`, button: again };
    case "stuck":
      return { title: "Helm isn’t responding", text: "Restart Helm’s engine to try again.", button: { label: "Restart Engine", action: { type: "restartEngine" } } };
    case "missing":
      return { title: "Helm is incomplete", text: "A part of the app is missing. Install Helm again, then try again.", button: again };
    case "refused":
      return { title: "Another Helm is running", text: `The engine on port ${port} belongs to a different Helm on this computer. Quit that one, then try again.`, button: again };
    case "noPages":
      return { title: "Another Helm is running", text: `The engine on port ${port} was started outside this app and can't show Helm in a browser. Stop or update it, then try again.`, button: again };
    default:
      return { title: "Helm couldn't start", text: "Its engine stopped right after starting.", button: again };
  }
}

export function setupView(facts: SetupFacts): SetupView {
  const { ardiaFound, ardiaRunning, plugin, connected, turnedOn, permissions, permissionsSkipped } = facts;
  const problem = problemOf(facts.engine);
  const rows: SetupView["permissions"] = !permissions ? [] : [
    { kind: "accessibility", title: "Accessibility", text: "Use the Right Option key and type what you say", granted: permissions.accessibility },
    { kind: "microphone", title: "Microphone", text: "Hear you when you dictate", granted: permissions.microphone },
    { kind: "screen", title: "Screen Recording", text: permissions.screen ? "Let ⌘J see what you point at" : "For what you point at. Allowed? Reopen Helm.", granted: permissions.screen },
  ];
  const added = plugin === "added" || connected;
  const enabled = connected || (added && turnedOn && !ardiaRunning);
  const list: (Omit<SetupStep, "state"> & { ok: boolean })[] = [
    { id: "ardia", title: "Install Ardia", ok: ardiaFound || connected, text: "Helm runs inside the Ardia browser.", button: { label: "Get Ardia", action: { type: "getArdia" } } },
    { id: "add", title: "Add Helm to Ardia", ok: added,
      text: facts.pluginError ?? (plugin === "removed" ? "Helm was taken out of Ardia." : "Helm is installing the plugin…"),
      ...((facts.pluginError || plugin === "removed") && { button: { label: "Add Helm", action: { type: "addPlugin" } } }) },
    { id: "enable", title: "Turn Helm on", ok: enabled,
      text: "In Ardia, open Settings › Plugins. If you don’t see Helm, quit and reopen Ardia.", button: { label: "Open Ardia", action: { type: "openPlugins" } } },
    ...(rows.length ? [{ id: "permissions" as const, title: "Allow ⌘J and dictation", ok: permissionsSkipped || rows.every((row) => row.granted) }] : []),
  ];
  const now = list.findIndex((step) => !step.ok);
  const steps = list.map(({ ok, text, button, ...step }, index): SetupStep => ({
    ...step, state: ok ? "done" : index === now ? "now" : "later", ...(index === now && { ...(text && { text }), ...(button && { button }) }),
  }));
  const done = !problem && now < 0 && facts.engine.state === "ready";
  return {
    ...(problem && { problem }), steps, permissions: rows, done,
    ...(steps.at(-1)?.id === "permissions" && steps.at(-1)!.state === "now" && { skip: { label: "Not Now", action: { type: "skipPermissions" } } }),
    ...(done && { open: { label: "Open Ardia", action: { type: "openArdia" } } }),
  };
}
