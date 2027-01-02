import { useEffect, useMemo, useRef, useState } from "react";
import {
  BookOpen, Bot, Brain, Building2, CalendarClock, CornerDownLeft, Download, FolderOpen, KeyRound, Laptop, LayoutGrid, Lock, MessageSquare, Mic, MoonStar, Plug, Repeat, Search, Settings, SlidersHorizontal, SquareKanban, Video, Workflow,
} from "lucide-react";
import { useShallow } from "zustand/react/shallow";
import { useIsDeveloperMode } from "../lib/dev-mode";
import type { HelmPlace } from "../lib/places-url";
import {
  buildQuickSearchItems, filterQuickSearchItems, type QuickSearchExtras, type QuickSearchItem,
} from "../lib/quick-search";
import { useHelmStore } from "../store/useHelmStore";
import { cx, Modal, Spinner } from "./ui";

/** Page-matched icon for every Quick Search result (never a generic gear for places). */
export function itemIcon(item: QuickSearchItem) {
  switch (item.place.place) {
    case "new-chat":
    case "chats":
    case "chat":
      return MessageSquare;
    case "board":
      return SquareKanban;
    case "apps":
    case "scripted":
      return LayoutGrid;
    case "automations":
      return Workflow;
    case "schedules":
      return CalendarClock;
    case "memory":
      return Brain;
    case "clips":
      return Video;
    case "settings":
      switch (item.place.tab) {
        case "general": return SlidersHorizontal;
        case "habits": return Repeat;
        case "memory": return Brain;
        case "quiet": return MoonStar;
        case "permissions": return Lock;
        case "dictation": return Mic;
        case "pods": return Laptop;
        case "hub": return Building2;
        case "integrations": return Plug;
        case "automations": return Workflow;
        case "skills": return BookOpen;
        case "harnesses": return Bot;
        case "secrets": return KeyRound;
        case "updates": return Download;
        default: return Settings;
      }
  }
}

/** Quick switcher (`Cmd/Ctrl+K`) searching the same Helm list as desktop search. */
export function QuickSearchModal({ onSelect, onClose }: {
  onSelect: (place: HelmPlace) => void;
  onClose: () => void;
}) {
  const { threads, tasks, projects, triggers, matters, mode, call, callSystem } = useHelmStore(useShallow((s) => ({
    threads: s.threads,
    tasks: s.tasks,
    projects: s.projects,
    triggers: s.triggers,
    matters: s.matters,
    mode: s.mode,
    call: s.call,
    callSystem: s.callSystem,
  })));
  const developerMode = useIsDeveloperMode();
  const [query, setQuery] = useState("");
  const [activeIndex, setActiveIndex] = useState(0);
  const [searching, setSearching] = useState(false);
  const [extras, setExtras] = useState<QuickSearchExtras>({});
  const inputRef = useRef<HTMLInputElement>(null);

  // Load apps, automations, and clips once when opened.
  useEffect(() => {
    if (mode !== "live") return;
    const ctrl = new AbortController();
    void Promise.allSettled([
      callSystem("apps.list", {}, ctrl.signal),
      callSystem("automations.list", {}, ctrl.signal),
      callSystem("clips.list", {}, ctrl.signal),
    ]).then(([appsRes, autoRes, clipsRes]) => {
      if (ctrl.signal.aborted) return;
      setExtras((prev) => ({
        ...prev,
        ...(appsRes.status === "fulfilled" ? { apps: appsRes.value.items } : {}),
        ...(autoRes.status === "fulfilled" ? { automations: autoRes.value.items } : {}),
        ...(clipsRes.status === "fulfilled" ? { clips: clipsRes.value.clips } : {}),
      }));
    });
    return () => ctrl.abort();
  }, [mode, callSystem]);

  // Debounced live daemon search for message contents, archived tasks, and memory.
  useEffect(() => {
    const trimmed = query.trim();
    if (mode !== "live" || trimmed.length < 2) {
      setSearching(false);
      setExtras((prev) => (prev.threadHits || prev.taskHits || prev.matterHits
        ? { ...prev, threadHits: undefined, taskHits: undefined, matterHits: undefined }
        : prev));
      return;
    }
    const ctrl = new AbortController();
    setSearching(true);
    const timer = setTimeout(() => {
      void Promise.allSettled([
        call("threads.search", { query: trimmed, limit: 12 }, ctrl.signal),
        call("tasks.list", { query: trimmed, limit: 12 }, ctrl.signal),
        call("memory.matters.search", { query: trimmed, limit: 8 }, ctrl.signal),
      ]).then(([threadsRes, tasksRes, mattersRes]) => {
        if (ctrl.signal.aborted) return;
        setSearching(false);
        setExtras((prev) => ({
          ...prev,
          threadHits: threadsRes.status === "fulfilled" ? threadsRes.value.items : undefined,
          taskHits: tasksRes.status === "fulfilled" ? tasksRes.value.items : undefined,
          matterHits: mattersRes.status === "fulfilled" ? mattersRes.value.matters : undefined,
        }));
      });
    }, 140);
    return () => { clearTimeout(timer); ctrl.abort(); };
  }, [query, mode, call]);

  const results = useMemo(() => {
    const all = buildQuickSearchItems({ threads, tasks, projects, triggers, matters, developerMode }, extras);
    return filterQuickSearchItems(all, query, 40);
  }, [threads, tasks, projects, triggers, matters, developerMode, extras, query]);

  useEffect(() => { setActiveIndex(0); }, [query]);
  useEffect(() => {
    if (activeIndex >= results.length && results.length > 0) setActiveIndex(results.length - 1);
  }, [activeIndex, results.length]);

  useEffect(() => {
    requestAnimationFrame(() => inputRef.current?.focus());
  }, []);

  const choose = (item: QuickSearchItem | undefined) => {
    if (!item) return;
    onClose();
    onSelect(item.place);
  };

  return (
    <Modal bare title="Search Helm" width={580} onClose={onClose}>
      <div data-quick-search className="flex max-h-[min(560px,calc(100vh-80px))] flex-col">
        <div className="flex h-12 shrink-0 items-center gap-2.5 border-b border-line px-4 transition-colors focus-within:border-line-2">
          <Search size={15} className="shrink-0 text-fg-3" />
          <input
            ref={inputRef}
            type="text"
            value={query}
            onChange={(e) => setQuery(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === "ArrowDown") {
                e.preventDefault();
                setActiveIndex((i) => (results.length ? (i + 1) % results.length : 0));
              } else if (e.key === "ArrowUp") {
                e.preventDefault();
                setActiveIndex((i) => (results.length ? (i - 1 + results.length) % results.length : 0));
              } else if (e.key === "Enter") {
                e.preventDefault();
                choose(results[activeIndex]);
              }
            }}
            aria-label="Search Helm"
            placeholder="Jump to a chat, task, app, schedule, memory, or setting…"
            className="h-full min-w-0 flex-1 bg-transparent text-sm text-fg outline-none placeholder:text-fg-3"
          />
          {searching && <Spinner size={13} />}
        </div>

        <div role="listbox" aria-label="Search results" className="min-h-0 flex-1 overflow-y-auto p-2">
          {results.length === 0 ? (
            <p className="px-3 py-8 text-center text-sm text-fg-3">Nothing matches “{query.trim()}”.</p>
          ) : (
            results.map((item, idx) => {
              const Icon = item.group === "Projects" ? FolderOpen : itemIcon(item);
              const selected = idx === activeIndex;
              return (
                <button
                  key={item.key}
                  type="button"
                  role="option"
                  aria-selected={selected}
                  data-quick-search-item={item.key}
                  onMouseEnter={() => setActiveIndex(idx)}
                  onClick={() => choose(item)}
                  className={cx(
                    "flex w-full items-center gap-2.5 rounded-lg px-3 py-2 text-left text-sm transition-colors",
                    selected ? "bg-active text-fg" : "text-fg-2 hover:bg-hover",
                  )}
                >
                  <Icon size={14} className="shrink-0 text-fg-3" />
                  <span className="min-w-0 flex-1 truncate font-medium">{item.title}</span>
                  {item.detail && <span className="max-w-[220px] shrink-0 truncate text-xs text-fg-3">{item.detail}</span>}
                  <span className={cx("shrink-0 rounded border border-line px-1.5 py-0.5 text-2xs", selected ? "text-fg-2" : "text-fg-3")}>{item.group}</span>
                </button>
              );
            })
          )}
        </div>

        <footer className="flex shrink-0 items-center justify-between border-t border-line px-4 py-2 text-2xs text-fg-3">
          <span>↑↓ move · <CornerDownLeft size={10} className="inline" /> open · Esc close</span>
          <span>{results.length} {results.length === 1 ? "result" : "results"}</span>
        </footer>
      </div>
    </Modal>
  );
}
