import { active } from "ardia/tabs";
import { isDark } from "ardia/theme";
import type { ViewContext } from "ardia/ui";
import { Icon, NativeSlot } from "ardia/widgets";
import KeepsPress from "./press";
import { askShortcut, openPlace, places } from "./places";
import { helm } from "./store";

export default function NewTabPage(_props: {}, cx: ViewContext<{}>) {
  const wired = cx.useRef(false);
  if (!wired.current) { wired.current = true; helm.views.add(() => cx.notify()); }
  // A private window is Ardia's own: chats are kept, and nothing of it should be.
  if (helm.inPrivate) return <div class="relative w-full h-full"><NativeSlot class="w-full h-full" /></div>;
  const shortcut = askShortcut();
  const selected = isDark() ? "bg-[#333a42]" : "bg-[#ffffff]";
  // Without a live Helm these would only lead to a dead page.
  const live = helm.link.state === "live";
  return (
    <div class="relative w-full h-full">
      <NativeSlot class="w-full h-full" />
      {/* Stay below the native field, including its minimum top on short windows. If the links and
          the hint won't both fit, the links wrap into a second, clipped column. */}
      <div class="absolute inset-0 flex flex-col flex-wrap overflow-hidden">
        <div class="w-full h-1/2 min-h-[258px] shrink-0" />
        {live ? (
          <div class="w-full mt-1 shrink-0 flex flex-row items-center justify-center text-[13px]">
            <div class="flex flex-row gap-1">
              <div class="relative">
                <KeepsPress label="Browse" />
                <div class={`flex items-center justify-center h-8 w-[77px] rounded-lg shadow-sm font-medium text-foreground ${selected}`}>Browse</div>
              </div>
              <div class="relative">
                <KeepsPress label="Chat" />
                <div class="flex items-center justify-center h-8 w-[60px] rounded-lg text-foreground/80 hover:bg-foreground/5 cursor-pointer"
                  onClick={() => { helm.chatHere().catch((error) => console.warn("[helm] Chat", String(error))); }}>Chat</div>
              </div>
            </div>
          </div>
        ) : null}
        <div class="w-full mt-3 mb-24 px-8 shrink-0 flex flex-row flex-wrap items-center justify-center gap-2.5">
          {(live ? places() : []).map(({ id, icon, name, count }) => (
            <div key={id} class="relative shrink-0">
              <KeepsPress label={name} />
              <div class="flex flex-row items-center gap-1.5 px-2.5 h-8 rounded-lg text-[13px] text-foreground/65 hover:bg-foreground/5 cursor-pointer"
                onClick={() => { openPlace(id, active()?.id).catch((error) => console.warn("[helm]", name, String(error))); }}>
                <Icon name={icon} color="muted" size={14} />
                <div>{name}</div>
                {count != null ? <div class="text-xs text-muted">{String(count)}</div> : null}
              </div>
            </div>
          ))}
        </div>
      </div>
      {shortcut ? (
        <div class="absolute left-4 right-4 bottom-16 flex flex-row justify-center text-center text-xs text-foreground/65">
          <div>{`${shortcut} to chat from anywhere`}</div>
        </div>
      ) : null}
    </div>
  );
}
