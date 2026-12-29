import type { ViewContext } from "ardia/ui";
import { NativeSlot } from "ardia/widgets";
import { helm } from "./store";
import { KEYWORD } from "./ask";

/** Ardia's New Tab page, with one quiet line that says how to ask Helm from its search field. */
export default function NewTabPage(_props: {}, cx: ViewContext<{}>) {
  const wired = cx.useRef(false);
  if (!wired.current) { wired.current = true; helm.views.add(() => cx.notify()); }
  return (
    <div class="relative w-full h-full">
      <NativeSlot class="w-full h-full" />
      {helm.asks ? (
        <div class="absolute left-0 right-0 bottom-6 flex flex-row items-center justify-center gap-1.5 text-xs text-muted">
          <div>Type</div>
          <div class="px-1.5 rounded bg-foreground/5 text-foreground/80">{KEYWORD}</div>
          <div>and a space to ask Helm</div>
        </div>
      ) : null}
    </div>
  );
}
