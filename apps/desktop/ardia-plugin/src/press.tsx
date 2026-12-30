import { TabHoverCard } from "ardia/widgets";

/**
 * Goes first in a box around one thing to press, so that it lies under it. With a press on anything else in it, Ardia
 * moves the keyboard to the plugin's view: Ardia's own field loses the cursor, and no page that comes on screen after
 * gets it, until the person clicks in one. Only Ardia's own buttons keep a press to themselves. A plugin has one in the
 * tab card, 244 x 44 at the card's lower left, so as many as the box needs lie here unseen.
 * A screen reader does find it, under `label`, and its press lands on the thing above. Without `onAction` the Tab key skips it.
 */
export default function KeepsPress({ label, width = 240 }: { label: string; width?: number }) {
  return (
    <div class="absolute inset-0 overflow-hidden opacity-0">
      {Array.from({ length: Math.ceil(width / 240) }, (_, at) => (
        <TabHoverCard key={at} class={`absolute left-[${at * 240 - 11}px] bottom-[-14px]`} actions={[{ id: "none", label }]} />
      ))}
    </div>
  );
}
