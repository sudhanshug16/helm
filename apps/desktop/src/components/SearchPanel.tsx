import { Blocks, Bookmark, Brain, Clock, FolderClosed, Globe, MessageSquare, ScanSearch, Search, Settings2, SquareKanban, SquarePen, Video, Zap, type LucideIcon } from "lucide-react";
import { useEffect, useLayoutEffect, useMemo, useRef, useState, type KeyboardEvent } from "react";
import { isMac } from "../lib/presentation";
import { mergeItems, searchSections, type OpenTab, type SearchGroup, type SearchItem } from "../lib/search-list";
import type { HelmSearchBridge, SearchMore } from "../lib/search-state";

const ICONS: Record<SearchGroup, LucideIcon> = {
  Tabs: Globe, Chats: MessageSquare, Work: SquareKanban, Projects: FolderClosed, Apps: Blocks, Automations: Zap, Clips: Video, Memory: Brain, Bookmarks: Bookmark, Helm: ScanSearch,
};
const PLACES: Partial<Record<string, LucideIcon>> = { "place:new-chat": SquarePen, "place:chats": Clock, "place:board": SquareKanban, "place:apps": Blocks, "place:automations": Zap, "place:clips": Video, "place:memory": Brain, "action:record": Video };
const iconOf = ({ key, group }: SearchItem) => PLACES[key] ?? (/^(place:)?settings/.test(key) ? Settings2 : ICONS[group]);
/** helmd searches inside chats, so it is asked once the person pauses. */
const PAUSE_MS = 90;
/** A held key repeats sooner than this, also the first time. */
const HELD_MS = 700;
const NOTHING: { base: string; tabs: OpenTab[] } & SearchMore = { base: "", tabs: [], bookmarks: [], visits: [] };

export function SearchPanel({ bridge, mac = isMac }: { bridge: HelmSearchBridge; mac?: boolean }) {
  const [helm, setHelm] = useState<SearchItem[]>([]);
  // Forgotten when the panel closes: Ardia's part is only for this one time.
  const [ardia, setArdia] = useState(NOTHING);
  const [typed, setTyped] = useState("");
  const [found, setFound] = useState<SearchItem[]>([]);
  /** The row the arrows went to. Without one it is the first, whatever comes in later. */
  const [picked, setPicked] = useState<string>();
  /** When P was last heard of: with the opening, then with each repeat. */
  const lastP = useRef(0);
  const field = useRef<HTMLInputElement>(null), list = useRef<HTMLDivElement>(null);

  useLayoutEffect(() => {
    const clear = () => { setArdia(NOTHING); setTyped(""); setFound([]); setPicked(undefined); };
    bridge.onOpen(({ base, dark, tabs }) => {
      clear();
      lastP.current = Date.now();
      document.documentElement.dataset.theme = dark ? "dark" : "light";
      setArdia({ ...NOTHING, base, tabs });
      field.current?.focus();
    });
    bridge.onMore((more) => setArdia((now) => now.base ? { ...now, ...more } : now));
    bridge.onItems(setHelm);
    bridge.onClose(clear);
    const focus = () => field.current?.focus();
    window.addEventListener("focus", focus);
    return () => window.removeEventListener("focus", focus);
  }, [bridge]);

  useEffect(() => {
    const text = typed.trim();
    if (text.length < 2) return;
    let old = false;
    const timer = setTimeout(() => { void bridge.find(text).then((items) => { if (!old) setFound(items); }, () => {}); }, PAUSE_MS);
    return () => { old = true; clearTimeout(timer); };
  }, [bridge, typed]);

  const items = useMemo(() => mergeItems(ardia.base, helm, ardia.tabs, ardia.bookmarks, ardia.visits), [helm, ardia]);
  const sections = useMemo(() => searchSections(items, typed, found), [items, typed, found]);
  const rows = sections.flatMap((section) => section.items);
  const at = Math.max(0, rows.findIndex((item) => item.key === picked));

  useEffect(() => { list.current?.querySelector('[aria-selected="true"]')?.scrollIntoView({ block: "nearest" }); }, [at, sections]);

  const onKey = (event: KeyboardEvent) => {
    if (event.nativeEvent.isComposing) return;
    const again = event.key.toLowerCase() === "p" && (mac ? event.metaKey : event.ctrlKey) && !event.shiftKey && !event.altKey;
    // Ctrl+N and Ctrl+P are down and up in every list on a Mac.
    const control = mac && event.ctrlKey && !event.metaKey && event.key;
    const step = event.key === "ArrowDown" || control === "n" ? 1 : event.key === "ArrowUp" || control === "p" ? -1 : 0;
    if (event.key === "Escape") bridge.close();
    else if (again) {
      // The key that opened it, still held down, must neither close it nor go on to the browser's Print. `repeat` alone doesn't
      // tell: closing hides the panel before the key is let go, and on Linux the next press then counts as held.
      const now = Date.now(), held = event.repeat && now - lastP.current < HELD_MS;
      lastP.current = now;
      if (!held) bridge.close();
    }
    else if (event.key === "Enter") { const item = rows[at]; if (item) bridge.choose(item.target); }
    else if (step && rows.length) setPicked(rows[(at + step + rows.length) % rows.length]!.key);
    else if (event.key !== "Tab") return;
    event.preventDefault();
  };

  let index = -1;
  return <div className="edge" onMouseDown={(event) => { if (event.target === event.currentTarget) bridge.close(); }}>
    <div className="card" onKeyDown={onKey} onMouseDown={(event) => { /* The keyboard stays in the field, wherever someone presses. */ if (event.target !== field.current) event.preventDefault(); }}>
      <label><Search size={17} aria-hidden /><input ref={field} autoFocus role="combobox" aria-expanded aria-controls="found" aria-activedescendant={rows.length ? `row-${at}` : undefined} aria-label="Search" placeholder="Search"
        spellCheck={false} autoComplete="off" value={typed} onChange={(event) => { setTyped(event.target.value); setPicked(undefined); }} /></label>
      {rows.length > 0 ? <div className="list" id="found" role="listbox" aria-label="Results" ref={list}>{sections.map((section) => <div key={section.title} role="group" aria-label={section.title}>
        <h2 aria-hidden>{section.title}</h2>
        {section.items.map((item) => {
          const own = ++index, Icon = iconOf(item);
          return <div key={item.key} id={`row-${own}`} role="option" aria-selected={own === at} className="row" onMouseMove={(event) => { if (own !== at && (event.movementX || event.movementY)) setPicked(item.key); }} onClick={() => bridge.choose(item.target)}>
            <Icon size={16} aria-hidden /><span className="title">{item.title}</span>{item.detail && <span className="detail">{item.detail}</span>}
          </div>;
        })}
      </div>)}</div> : typed.trim() && <p>Nothing found</p>}
    </div>
  </div>;
}
