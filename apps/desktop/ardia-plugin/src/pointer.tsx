import { NativeSlot } from "ardia/widgets";
import KeepsPress from "./press";
import { helm } from "./store";

/**
 * Around a row's own view, never drawn again. Ardia loses what the pointer does in the moment it draws a view anew, and a
 * row with a turning mark is drawn seven times a second: it kept its close button, or missed its mark, long after the pointer had left.
 */
export default function PointerOf({ tabId, label }: { tabId: string; label: string }) {
  const row = () => helm.pointers.get(tabId);
  return (
    <div class="relative w-full" onHover={({ hovered }: { hovered: boolean }) => row()?.hover(hovered)} onMouseMove={() => row()?.moved?.()} onKeyDown={() => row()?.typed?.()}>
      <KeepsPress label={label} width={helm.sidebar} />
      <NativeSlot class="w-full h-auto" />
    </div>
  );
}
