import { active } from "ardia/tabs";
import type { ViewContext } from "ardia/ui";
import { Icon, NativeSlot } from "ardia/widgets";
import { askShortcut, openPlace, places } from "./places";
import { helm } from "./store";

export default function NewTabPage(_props: {}, cx: ViewContext<{}>) {
  const wired = cx.useRef(false);
  if (!wired.current) { wired.current = true; helm.views.add(() => cx.notify()); }
  const shortcut = askShortcut();
  const hint = shortcut
    ? `${shortcut} to chat${helm.asks ? `, or type ${helm.asks} and a space` : ""}`
    : helm.asks ? `Type ${helm.asks} and a space to chat` : "";
  return (
    <div class="relative w-full h-full">
      <NativeSlot class="w-full h-full" />
      {/* Stay below the native field, including its minimum top on short windows. If the links and
          the hint won't both fit, the links wrap into a second, clipped column. */}
      <div class="absolute inset-0 flex flex-col flex-wrap overflow-hidden">
        <div class="w-full h-1/2 min-h-[258px] shrink-0" />
        <div class="w-full mt-1 mb-24 px-8 shrink-0 flex flex-row flex-wrap items-center justify-center gap-2.5">
          {places().map(({ id, icon, name, count }) => (
            <div key={id} class="flex flex-row shrink-0 items-center gap-1.5 px-2.5 h-8 rounded-lg text-[13px] text-foreground/80 hover:bg-foreground/5 cursor-pointer"
              onClick={() => { openPlace(id, active()?.id).catch((error) => console.warn("[helm]", name, String(error))); }}>
              <Icon name={icon} color="muted" size={14} />
              <div>{name}</div>
              {count != null ? <div class="text-xs text-muted">{String(count)}</div> : null}
            </div>
          ))}
        </div>
      </div>
      {hint ? (
        <div class="absolute left-4 right-4 bottom-16 flex flex-row justify-center text-center text-xs text-foreground/65">
          <div>{hint}</div>
        </div>
      ) : null}
    </div>
  );
}
