import { useState } from "react";
import {
  ALargeSmall, AlignJustify, Badge, Calendar, CalendarClock, CalendarRange, ChartArea, ChartColumn, ChartLine, ChartPie, ChevronRight, ChevronsUpDown,
  CircleAlert, CircleDot, Clock, Columns3, Component, Donut, FileText, Gauge, GripVertical, Hash, Heading, Image, Kanban, LayoutGrid,
  List, ListChecks, ListFilter, Mail, Map, MessageSquare, Minus, MousePointerClick, Palette, Search, SeparatorVertical, SlidersHorizontal,
  SquareCheck, Star, Table2, TextCursorInput, ToggleLeft, TrendingUp,
  Braces, CalendarDays, FileCode2, History, ListCollapse, PanelTop, Tags, LayoutPanelTop, SquareStack, ClipboardList,
} from "lucide-react";
import {
  createStudioComponent, createStudioDefinition, newStudioId, STUDIO_COMPONENT_CATALOG, STUDIO_LIMITS, studioCatalogType,
  type AppDoc, type ComponentId, type DefinitionId, type PageId, type StudioCatalogType, type StudioComponent, type StudioOp,
} from "@helm/protocol";
import { cx, Modal } from "../../components/ui";
import { componentTitle, newComponentId, requiredParams } from "./model";

const icons = {
  table: Table2, detail: FileText, filters: ListFilter, form: ClipboardList, section: LayoutPanelTop, tabs: PanelTop, columns: Columns3, dialog: SquareStack,
  code: FileCode2, recordHistory: History, recordComments: MessageSquare, media: Image,
  switch: ToggleLeft, checkbox: SquareCheck,
  textInput: TextCursorInput, search: Search, textarea: AlignJustify, email: Mail, color: Palette, number: Hash, slider: SlidersHorizontal,
  rating: Star, date: Calendar, time: Clock, dateTime: CalendarClock, dateRange: CalendarRange, select: ChevronsUpDown,
  multiselect: ListChecks, radio: CircleDot, segmented: Columns3, button: MousePointerClick, heading: Heading, markdown: ALargeSmall,
  badge: Badge, alert: CircleAlert, divider: Minus, spacer: SeparatorVertical, progress: Gauge, stat: TrendingUp,
  list: List, cards: LayoutGrid, kanban: Kanban, barChart: ChartColumn, lineChart: ChartLine, areaChart: ChartArea, pieChart: ChartPie,
  donutChart: Donut, map: Map, custom: Component,
  calendar: CalendarDays, timeline: History, recordTabs: PanelTop, accordion: ListCollapse, tagList: Tags, jsonExplorer: Braces, codeViewer: FileCode2,
} satisfies Record<StudioCatalogType, typeof Table2>;

const entries = STUDIO_COMPONENT_CATALOG;
const groups = [...new Set(entries.map((entry) => entry.group))];
export const catalogEntry = (type: StudioCatalogType) => entries.find((entry) => entry.type === type);
export const catalogLabel = (component: StudioComponent) => catalogEntry(studioCatalogType(component))!.label;
export const catalogIcon = (component: StudioComponent) => icons[studioCatalogType(component)];

export const DRAG_TYPE = "application/x-helm-studio";
export type InsertItem = { type: StudioCatalogType; definitionId?: DefinitionId };
export type DragPayload = ({ kind: "new" } & InsertItem) | { kind: "move"; id: ComponentId };

/** Creating the first instance and its reusable definition is one undoable operation. */
export function insertOps(doc: AppDoc, pageId: PageId, item: InsertItem, index: number, name?: string) {
  const ops: StudioOp[] = [];
  const { type } = item;
  let definitionId = item.definitionId;
  if (type === "custom" && !definitionId) {
    definitionId = newStudioId("definition");
    ops.push({ op: "upsertDefinition", definitionId, definition: createStudioDefinition(name) });
  }
  const componentId = newComponentId();
  const component = createStudioComponent(type, pageId, definitionId);
  if (component.type === "widget" && component.kind === "markdown" && !doc.pages[pageId]?.components.length) component.text = `# ${doc.pages[pageId]?.name}`;
  if (component.type === "widget" && component.kind === "button" && component.action === "link") {
    const target = (Object.keys(doc.pages) as PageId[]).find((id) => id !== pageId && !requiredParams(doc, id).length) ?? doc.homePageId;
    component.link = { kind: "page", pageId: target };
    component.label = `Open ${doc.pages[target]?.name ?? "Home"}`.slice(0, 80);
  }
  ops.push({ op: "addComponent", pageId, componentId, component, index });
  return { ops, componentId };
}

export function NameDefinition({ onCreate, onClose }: { onCreate(name: string): void; onClose(): void }) {
  const [name, setName] = useState("");
  return <Modal title="New custom component" width={420} description="Name this reusable layout. Describe its parts and data in Chat, then add more instances from Insert." onClose={onClose}>
    <form onSubmit={(e) => { e.preventDefault(); if (name.trim()) onCreate(name.trim()); }}>
      <label className="label">Component name<input autoFocus className="field" value={name} placeholder="e.g. Weekly summary" maxLength={80} onChange={(e) => setName(e.target.value)} /></label>
      <div className="mt-4 flex justify-end gap-2"><button type="button" className="btn" onClick={onClose}>Cancel</button>
        <button type="submit" disabled={!name.trim()} className="btn btn-primary">Create component</button></div>
    </form>
  </Modal>;
}

export function PaletteButton({ item, name, onInsert, compact }: { item: InsertItem; name?: string; onInsert(item: InsertItem): void; compact?: boolean }) {
  const entry = catalogEntry(item.type)!;
  const Icon = icons[item.type];
  return <button type="button" draggable onClick={(e) => { e.stopPropagation(); onInsert(item); }} title={entry.description}
    onDragStart={(e) => { e.dataTransfer.setData(DRAG_TYPE, JSON.stringify({ kind: "new", ...item } satisfies DragPayload)); e.dataTransfer.effectAllowed = "copy"; }}
    className={compact
      ? "inline-flex h-7 shrink-0 items-center gap-1.5 rounded-lg border border-line px-2.5 text-[12.5px] font-medium text-fg hover:border-line-2 hover:bg-field"
      : "group flex h-[29px] w-full cursor-grab items-center gap-2 rounded-md px-2 text-left text-[12.5px] text-fg hover:bg-field active:cursor-grabbing"}>
    <Icon size={14} className="shrink-0 text-fg-2" /><span className="truncate">{name ?? entry.label}</span>
    {!compact && <GripVertical size={12} className="ml-auto shrink-0 text-fg-3 opacity-0 group-hover:opacity-100" />}
  </button>;
}

export function InsertPalette({ doc, pageId, selected, onSelect, onInsert, sources }: {
  doc: AppDoc; pageId: PageId; selected?: ComponentId; onSelect(id: ComponentId): void; onInsert(item: InsertItem): void; sources?: string;
}) {
  const [outline, setOutline] = useState(false);
  const [search, setSearch] = useState("");
  const [expanded, setExpanded] = useState<string[]>(["Data", "Content"]);
  const term = search.trim().toLowerCase();
  const matches = entries.filter((entry) => `${entry.label} ${entry.type} ${entry.group} ${entry.description}`.toLowerCase().includes(term));
  const definitions = Object.entries(doc.definitions ?? {}).filter(([, def]) => def.name.toLowerCase().includes(term));
  const page = doc.pages[pageId];
  return <aside aria-label="Insert and outline"
    className="@container/insert flex min-h-0 min-w-0 flex-col overflow-hidden rounded-xl border border-line bg-raised shadow-card"
    onKeyDown={(e) => { if (e.key === "Escape") { e.stopPropagation(); setSearch(""); } }}>
    <div className="flex shrink-0 items-center gap-1 border-b border-line px-2 py-1.5">
      {["Insert", "Outline"].map((label, i) => <button type="button" key={label} aria-pressed={outline === !!i} onClick={() => setOutline(!!i)}
        className={cx("h-7 rounded-md px-2.5 text-xs font-medium", outline === !!i ? "bg-active text-fg" : "text-fg-2 hover:bg-field")}>{label}</button>)}
      {sources && <span className="ml-auto truncate px-1 text-xs text-fg-2" title={sources}>{sources}</span>}
    </div>
    {outline ? <div className="min-h-0 overflow-y-auto p-2">
      <h3 className="section-title truncate px-2 py-1">{page?.name}</h3>
      {page?.components.length ? page.components.map((id) => {
        const component = doc.components[id];
        if (!component) return null;
        const Icon = catalogIcon(component);
        return <button key={id} type="button" aria-current={selected === id || undefined} onClick={() => onSelect(id)}
          className={cx("flex h-7 w-full items-center gap-2 rounded-md px-2 text-left text-xs", selected === id ? "bg-info-soft text-fg" : "text-fg-2 hover:bg-field")}>
          <Icon size={13} className="shrink-0" /><span className="truncate">{componentTitle(doc, id)}</span>
        </button>;
      }) : <p className="p-2 text-xs text-fg-2">Empty page</p>}
    </div> : page && page.components.length >= STUDIO_LIMITS.maxComponentsPerPage ? (
      <div role="status" className="rounded-lg border border-line bg-field p-3 text-xs leading-5 text-fg-2">
        <p className="mb-1 font-medium text-fg">This page is full</p>
        It has {STUDIO_LIMITS.maxComponentsPerPage} components. Choose <b>New page</b> in the page menu or remove a component to make room.
      </div>
    ) : <>
      <label className="relative mx-2 mt-2 flex shrink-0 items-center">
        <Search size={13} className="pointer-events-none absolute left-2.5 text-fg-3" />
        <input type="search" aria-label="Search components" placeholder="Search components" className="field h-7 pl-7 text-xs" value={search}
          onChange={(e) => setSearch(e.target.value)}
          onKeyDown={(e) => { if (e.key === "Enter" && term && matches[0]) onInsert({ type: matches[0].type }); }} />
      </label>
      <div className="min-h-0 flex-1 overflow-y-auto p-2">
        {groups.map((group) => {
          const found = matches.filter((entry) => entry.group === group);
          if (!found.length && !(group === "Custom" && definitions.length)) return null;
          const open = !!term || expanded.includes(group);
          return <section key={group} className="mb-1">
            <button type="button" aria-expanded={open} disabled={!!term}
              className="flex h-7 w-full items-center gap-1.5 rounded-md px-1.5 text-xs font-medium text-fg-2 enabled:hover:bg-field"
              onClick={() => setExpanded(open ? expanded.filter((g) => g !== group) : [...expanded, group])}>
              <ChevronRight size={12} className={open ? "rotate-90" : ""} />{group}
              <span className="ml-auto text-2xs text-fg-3">{found.length + (group === "Custom" ? definitions.length : 0)}</span>
            </button>
            {open && <div className="grid grid-cols-[repeat(auto-fill,minmax(min(145px,100%),1fr))] gap-x-1">
              {found.map(({ type }) => <PaletteButton key={type} item={{ type }} onInsert={onInsert} />)}
              {group === "Custom" && definitions.map(([id, def]) =>
                <PaletteButton key={id} item={{ type: "custom", definitionId: id as DefinitionId }} name={def.name} onInsert={onInsert} />)}
            </div>}
          </section>;
        })}
        {!matches.length && !definitions.length && <p className="p-2 text-xs text-fg-2">No matching components.</p>}
      </div>
      <p className="shrink-0 border-t border-line px-3 py-1.5 text-2xs leading-4 text-fg-2">Drag onto the page, or click to add after the selection.</p>
    </>}
  </aside>;
}
