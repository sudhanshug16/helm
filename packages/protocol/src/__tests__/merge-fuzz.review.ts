/**
 * Independent randomized fuzzer for `packages/protocol/src/merge.ts`
 * (`.review.ts` so `bun test` does not run 20,000+ rounds on every quick check).
 *
 * Run 20,000 rounds (default):
 *   TMPDIR=/private/tmp bun packages/protocol/src/__tests__/merge-fuzz.review.ts
 *
 * Custom rounds or single seed reproduction:
 *   TMPDIR=/private/tmp bun packages/protocol/src/__tests__/merge-fuzz.review.ts --rounds 25000 --start 1
 *   TMPDIR=/private/tmp bun packages/protocol/src/__tests__/merge-fuzz.review.ts --seed 4219 --verbose
 */
import {
  type AppDoc,
  AppDocSchema,
  apply,
  applyStudioEdit,
  canonicalAppDoc,
  type ComponentId,
  componentParentMap,
  type ConflictAnswer,
  createBlankApp,
  duplicateComponentTree,
  duplicatePageTree,
  isContainerComponent,
  type ItemId,
  merge,
  type PageId,
  pageAllComponentIds,
  type QueryId,
  semanticHashAppDoc,
  staticCheckApp,
  type StudioComponent,
  type StudioOp,
  STUDIO_LIMITS,
  words,
} from "../index";

// ---------------------------------------------------------------------------
// Deterministic Seeded PRNG (mulberry32)
// ---------------------------------------------------------------------------

class Rng {
  private s: number;
  constructor(seed: number) {
    this.s = seed >>> 0;
  }
  next(): number {
    let t = (this.s += 0x6d2b79f5);
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  }
  int(min: number, max: number): number {
    return min + Math.floor(this.next() * (max - min + 1));
  }
  pick<T>(arr: readonly T[]): T {
    return arr[Math.floor(this.next() * arr.length)]!;
  }
  chance(p: number): boolean {
    return this.next() < p;
  }
  id(prefix: string): string {
    const chars = "0123456789ABCDEFGHJKMNPQRSTVWXYZ";
    let tail = "";
    for (let i = 0; i < 10; i++) tail += chars[this.int(0, chars.length - 1)]!;
    return `${prefix}_${tail}`;
  }
}

// ---------------------------------------------------------------------------
// Random AppDoc builder & mutator (nested containers, inner lists, code, dup)
// ---------------------------------------------------------------------------

const FIELDS = ["id", "customer", "status", "phone", "total", "driver", "notes", "priority", "zone"] as const;
const BANNED_WORDS = /\b(studio|publish|draft|source|query|queries|schema|mcp|repository|merge|conflict|fork|template)\b/i;

function makeInitialApp(rng: Rng): AppDoc {
  const home = "pg_home0001" as PageId;
  const sub = "pg_orders01" as PageId;
  const b = createBlankApp({ id: "app_fuzz0001", name: "Laundry Ops", homePageId: home });
  const ops: StudioOp[] = [
    { op: "upsertConnection", slot: "ops", connection: { name: "Laundry Ops", url: "https://ops.example.com/mcp", why: "Orders and drivers" } },
    { op: "addPage", pageId: sub, name: "Orders", returnTo: home },
    { op: "upsertQuery", queryId: "qry_orders01", query: { kind: "list", pageId: sub, connection: "ops", resource: "orders", fields: [...FIELDS] } },
    {
      op: "addComponent",
      pageId: sub,
      componentId: "cmp_tabs0001",
      component: {
        type: "tabs",
        label: "Views",
        tabs: [
          { id: "tab_all00001" as ItemId, label: "All", children: [] },
          { id: "tab_late0001" as ItemId, label: "Late", children: [] },
        ],
      },
    },
    {
      op: "addComponent",
      pageId: sub,
      parentId: "cmp_tabs0001",
      slotId: "tab_all00001" as ItemId,
      componentId: "cmp_table001",
      component: {
        type: "table",
        title: "Orders",
        query: "qry_orders01",
        columns: [
          { id: "col_id000001" as ItemId, label: "ID", field: "id" },
          { id: "col_cust0001" as ItemId, label: "Customer", field: "customer" },
          { id: "col_stat0001" as ItemId, label: "Status", field: "status" },
        ],
        rowButtons: [{ id: "btn_home0001" as ItemId, label: "Home", link: { kind: "page", pageId: home } }],
        emptyText: "No orders yet.",
      },
    },
    {
      op: "addComponent",
      pageId: home,
      componentId: "cmp_sec00001",
      component: { type: "section", title: "Overview", children: [] },
    },
    {
      op: "addComponent",
      pageId: home,
      parentId: "cmp_sec00001",
      componentId: "cmp_md000001",
      component: { type: "widget", kind: "markdown", label: "Welcome", text: "Welcome\nCheck late orders\nAssign drivers\nClose shifts" },
    },
    {
      op: "addComponent",
      pageId: home,
      componentId: "cmp_nav00001",
      component: { type: "widget", kind: "button", label: "Orders", action: "link", link: { kind: "page", pageId: sub } },
    },
    {
      op: "addComponent",
      pageId: home,
      componentId: "cmp_code0001",
      component: { type: "code", title: "Board", html: "<div>v0</div>", js: "console.log(0);", fallback: "Board unavailable." },
    },
  ];
  const res = applyStudioEdit(b, { baseRevision: 0, ops });
  if (!res.ok) throw new Error(`initial app failed: ${res.message}`);
  // Apply 1-2 initial random edits for variety across seeds.
  return mutateApp(res.doc, rng, rng.int(1, 2));
}

function tryApply(doc: AppDoc, ops: StudioOp[]): AppDoc {
  const res = applyStudioEdit(doc, { baseRevision: doc.revision, ops });
  return res.ok ? res.doc : doc;
}

function mutateApp(start: AppDoc, rng: Rng, steps: number): AppDoc {
  let doc = start;
  for (let s = 0; s < steps; s++) {
    const pages = Object.keys(doc.pages) as PageId[];
    const comps = Object.keys(doc.components) as ComponentId[];
    const action = rng.int(0, 15);

    if (action === 0) {
      // Rename app or description
      doc = tryApply(doc, [{ op: "setApp", name: `Desk ${rng.int(1, 99)}`, description: `Updated ${rng.int(1, 99)}` }]);
    } else if (action === 1 && pages.length < 6) {
      // Add a new page with a markdown part
      const pid = rng.id("pg") as PageId;
      const cid = rng.id("cmp") as ComponentId;
      doc = tryApply(doc, [
        { op: "addPage", pageId: pid, name: `Page ${rng.int(1, 99)}`, returnTo: doc.homePageId },
        { op: "addComponent", pageId: pid, componentId: cid, component: { type: "widget", kind: "markdown", label: "Note", text: `Hello ${rng.int(1, 99)}` } },
      ]);
    } else if (action === 2 && pages.length > 1) {
      // Rename or delete a non-home page
      const nonHome = pages.filter((p) => p !== doc.homePageId);
      const pid = rng.pick(nonHome);
      if (rng.chance(0.35)) {
        doc = tryApply(doc, [{ op: "removePage", pageId: pid }]);
      } else {
        doc = tryApply(doc, [{ op: "updatePage", pageId: pid, name: `Orders ${rng.int(1, 99)}` }]);
      }
    } else if (action === 3 && comps.length > 0) {
      // Edit a table's columns (add / rename / reorder / remove)
      const tables = comps.filter((c) => doc.components[c]?.type === "table");
      if (tables.length > 0) {
        const tid = rng.pick(tables);
        const t = structuredClone(doc.components[tid]!);
        if (t.type === "table") {
          const kind = rng.int(0, 3);
          if (kind === 0 && t.columns.length < 10) {
            const f = rng.pick(FIELDS);
            t.columns.push({ id: rng.id("col") as ItemId, label: `Col ${f} ${rng.int(1, 99)}`, field: f });
          } else if (kind === 1 && t.columns.length > 1) {
            const idx = rng.int(0, t.columns.length - 1);
            t.columns[idx]!.label = `Label ${rng.int(1, 99)}`;
          } else if (kind === 2 && t.columns.length > 1) {
            const i = rng.int(0, t.columns.length - 1);
            const [item] = t.columns.splice(i, 1);
            t.columns.splice(rng.int(0, t.columns.length), 0, item!);
          } else if (kind === 3 && t.columns.length > 1) {
            t.columns.splice(rng.int(0, t.columns.length - 1), 1);
          }
          doc = tryApply(doc, [{ op: "updateComponent", componentId: tid, component: t }]);
        }
      }
    } else if (action === 4 && comps.length > 0) {
      // Add or rename a tab inside a tabs container
      const tabsIds = comps.filter((c) => doc.components[c]?.type === "tabs");
      if (tabsIds.length > 0) {
        const cid = rng.pick(tabsIds);
        const tabs = structuredClone(doc.components[cid]!);
        if (tabs.type === "tabs") {
          if (rng.chance(0.5) && tabs.tabs.length < 6) {
            tabs.tabs.push({ id: rng.id("tab") as ItemId, label: `Tab ${rng.int(1, 99)}`, children: [] });
          } else {
            const idx = rng.int(0, tabs.tabs.length - 1);
            tabs.tabs[idx]!.label = `Tab ${rng.int(1, 99)}`;
          }
          doc = tryApply(doc, [{ op: "updateComponent", componentId: cid, component: tabs }]);
        }
      }
    } else if (action === 5 && comps.length > 0) {
      // Move a component into a container slot, another container, or page top-level (or reorder inside same container)
      const cid = rng.pick(comps);
      const pMap = componentParentMap(doc);
      const cur = pMap.get(cid);
      if (cur) {
        const pageComps = pageAllComponentIds(doc, cur.parent.pageId);
        const containers = pageComps.filter((id) => id !== cid && isContainerComponent(doc.components[id]!));
        if (containers.length > 0 && rng.chance(0.6)) {
          const targetContId = rng.pick(containers);
          const cont = doc.components[targetContId]!;
          let slotId: ItemId | undefined;
          if (cont.type === "tabs") slotId = rng.pick(cont.tabs).id;
          else if (cont.type === "columns") slotId = rng.pick(cont.columns).id;
          doc = tryApply(doc, [{ op: "moveComponent", componentId: cid, parentId: targetContId, ...(slotId ? { slotId } : {}), index: rng.int(0, 3) }]);
        } else {
          doc = tryApply(doc, [{ op: "moveComponent", componentId: cid, parentId: null, index: rng.int(0, 5) }]);
        }
      }
    } else if (action === 6) {
      // Add a new container (section, dialog, tabs, columns) or leaf widget
      const pid = rng.pick(pages);
      if (pageAllComponentIds(doc, pid).length < 18) {
        const cid = rng.id("cmp") as ComponentId;
        const pick = rng.int(0, 4);
        let comp: StudioComponent;
        if (pick === 0) comp = { type: "section", title: `Section ${rng.int(1, 99)}`, children: [] };
        else if (pick === 1) comp = { type: "dialog", title: `Dialog ${rng.int(1, 99)}`, triggerLabel: "Open", children: [] };
        else if (pick === 2) comp = { type: "columns", columns: [{ id: rng.id("col") as ItemId, span: 6, children: [] }, { id: rng.id("col") as ItemId, span: 6, children: [] }] };
        else if (pick === 3) comp = { type: "widget", kind: "markdown", label: `Note ${rng.int(1, 99)}`, text: `A\nB ${rng.int(1, 99)}\nC` };
        else comp = { type: "code", title: `Widget ${rng.int(1, 99)}`, html: `<div>${rng.int(1, 99)}</div>`, js: `console.log(${rng.int(1, 99)});`, fallback: "Fallback." };
        doc = tryApply(doc, [{ op: "addComponent", pageId: pid, componentId: cid, component: comp }]);
      }
    } else if (action === 7 && comps.length > 0) {
      // Edit a `code` part
      const codes = comps.filter((c) => doc.components[c]?.type === "code");
      if (codes.length > 0) {
        const cid = rng.pick(codes);
        const c = structuredClone(doc.components[cid]!);
        if (c.type === "code") {
          c.js = `console.log(${rng.int(1, 999)});`;
          c.html = `<div>v${rng.int(1, 999)}</div>`;
          doc = tryApply(doc, [{ op: "updateComponent", componentId: cid, component: c }]);
        }
      }
    } else if (action === 8 && comps.length > 0) {
      // Edit a markdown part (non-overlapping line edit or full edit)
      const mds = comps.filter((c) => {
        const comp = doc.components[c];
        return comp?.type === "widget" && comp.kind === "markdown";
      });
      if (mds.length > 0) {
        const cid = rng.pick(mds);
        const c = structuredClone(doc.components[cid]!);
        if (c.type === "widget" && c.kind === "markdown") {
          const lines = c.text.split("\n");
          const idx = rng.int(0, lines.length - 1);
          lines[idx] = `Edited line ${idx} (${rng.int(1, 99)})`;
          c.text = lines.join("\n");
          doc = tryApply(doc, [{ op: "updateComponent", componentId: cid, component: c }]);
        }
      }
    } else if (action === 9 && comps.length > 2) {
      // Remove a component (possibly a container!)
      const cid = rng.pick(comps);
      doc = tryApply(doc, [{ op: "removeComponent", componentId: cid }]);
    } else if (action === 10 && comps.length > 0) {
      // Duplicate a component (including nested containers!)
      const cid = rng.pick(comps);
      const pid = componentParentMap(doc).get(cid)?.parent.pageId;
      if (pid && pageAllComponentIds(doc, pid).length < 15) {
        const dup = duplicateComponentTree(doc, cid);
        const pageQCount = Object.values(doc.queries).filter((q) => q.pageId === pid).length;
        if (pageQCount + Object.keys(dup.queries).length <= STUDIO_LIMITS.pageCallBudget) {
          doc = tryApply(doc, [{ op: "duplicateComponent", sourceComponentId: cid }]);
        }
      }
    } else if (action === 11 && pages.length < 5) {
      // Duplicate a page
      const pid = rng.pick(pages);
      const dup = duplicatePageTree(doc, pid, { name: `Copy ${rng.int(1, 99)}` });
      const merged: AppDoc = {
        ...doc,
        revision: doc.revision + 1,
        pages: { ...doc.pages, [dup.pageId]: dup.page },
        components: { ...doc.components, ...dup.components },
        queries: { ...doc.queries, ...dup.queries },
      };
      if (staticCheckApp(merged).ok) doc = merged;
    } else if (action === 12) {
      // Edit query fields / pageSize
      const qids = Object.keys(doc.queries) as QueryId[];
      if (qids.length > 0) {
        const qid = rng.pick(qids);
        const q = structuredClone(doc.queries[qid]!);
        if (q.kind === "list") {
          q.pageSize = rng.pick([10, 25, 50, 100]);
          doc = tryApply(doc, [{ op: "upsertQuery", queryId: qid, query: q }]);
        }
      }
    } else if (action === 13) {
      // Add or update a connection slot
      const slot = rng.pick(["ops", "billing", "crm"]);
      doc = tryApply(doc, [{
        op: "upsertConnection",
        slot,
        connection: { name: `Server ${slot}`, url: `https://${slot}.example.com/v${rng.int(1, 5)}/mcp`, why: `Read ${slot} data` },
      }]);
    } else if (action === 14) {
      // Add a declared action
      const aid = rng.id("act") as `act_${string}`;
      doc = tryApply(doc, [{
        op: "upsertAction",
        actionId: aid,
        action: {
          label: `Action ${rng.int(1, 99)}`,
          connection: "ops",
          tool: `orders_do_${rng.int(1, 9)}`,
          input: { note: { const: `v${rng.int(1, 9)}` } },
          confirm: { title: "Run action?" },
        },
      }]);
    } else if (action === 15) {
      // Reorder components on a page
      const pid = rng.pick(pages);
      const list = doc.pages[pid]!.components;
      if (list.length > 1) {
        const cid = rng.pick(list);
        doc = tryApply(doc, [{ op: "moveComponent", componentId: cid, index: rng.int(0, list.length - 1) }]);
      }
    }
  }
  return canonicalAppDoc(doc);
}

// ---------------------------------------------------------------------------
// Assertions
// ---------------------------------------------------------------------------

function assertValidApp(doc: AppDoc, label: string): void {
  const parsed = AppDocSchema.safeParse(doc);
  if (!parsed.success) {
    throw new Error(`[${label}] AppDocSchema failed: ${parsed.error.message}`);
  }
  const check = staticCheckApp(doc);
  if (!check.ok) {
    throw new Error(`[${label}] staticCheckApp failed: ${check.oneLineIssues.join("; ")}`);
  }
  // No duplicate placements anywhere.
  const seen = new Set<string>();
  for (const page of Object.values(doc.pages)) {
    for (const cid of page.components) {
      if (seen.has(cid)) throw new Error(`[${label}] duplicate component ${cid}`);
      seen.add(cid);
    }
  }
  for (const c of Object.values(doc.components)) {
    if (c.type === "section" || c.type === "dialog") {
      for (const cid of c.children) {
        if (seen.has(cid)) throw new Error(`[${label}] duplicate component ${cid}`);
        seen.add(cid);
      }
    } else if (c.type === "tabs") {
      for (const t of c.tabs) for (const cid of t.children) {
        if (seen.has(cid)) throw new Error(`[${label}] duplicate component ${cid}`);
        seen.add(cid);
      }
    } else if (c.type === "columns") {
      for (const col of c.columns) for (const cid of col.children) {
        if (seen.has(cid)) throw new Error(`[${label}] duplicate component ${cid}`);
        seen.add(cid);
      }
    }
  }
}

function assertWordsClean(text: string, label: string): void {
  if (BANNED_WORDS.test(text)) {
    throw new Error(`[${label}] words() leaked banned jargon: "${text}"`);
  }
}

// ---------------------------------------------------------------------------
// Scenarios run across 20,000+ rounds
// ---------------------------------------------------------------------------

function runRound(seed: number, scenario: number): void {
  const rng = new Rng(seed);

  if (scenario === 0) {
    // 1. Core 3-way merge properties: identities, preservation, validity, conflict apply, remembered answers.
    const b = makeInitialApp(rng);
    const m = mutateApp(b, rng, rng.int(1, 5));
    const t = mutateApp(b, rng, rng.int(1, 5));

    // Identity 1: merge(b, m, b) = m
    const id1 = merge(b, m, b);
    if (id1.conflicts.length !== 0 || semanticHashAppDoc(id1.result) !== semanticHashAppDoc(m)) {
      throw new Error(`seed ${seed}: merge(b, m, b) != m`);
    }
    assertValidApp(id1.result, `seed ${seed} id1`);

    // Identity 2: merge(b, b, t) = t
    const id2 = merge(b, b, t);
    if (id2.conflicts.length !== 0 || semanticHashAppDoc(id2.result) !== semanticHashAppDoc(t)) {
      throw new Error(`seed ${seed}: merge(b, b, t) != t`);
    }
    assertValidApp(id2.result, `seed ${seed} id2`);

    // Identity 3: merge(b, m, m) = m
    const id3 = merge(b, m, m);
    if (id3.conflicts.length !== 0 || semanticHashAppDoc(id3.result) !== semanticHashAppDoc(m)) {
      throw new Error(`seed ${seed}: merge(b, m, m) != m`);
    }

    // General merge(b, m, t)
    const res = merge(b, m, t);
    assertValidApp(res.result, `seed ${seed} merge`);
    assertWordsClean(words(res.news), `seed ${seed} news words`);
    assertWordsClean(words(res.kept), `seed ${seed} kept words`);

    // Preservation: if mine changed a top-level scalar (name) from base and theirs didn't, mine stays.
    if (m.name !== b.name && t.name === b.name && res.result.name !== m.name) {
      throw new Error(`seed ${seed}: mine.name disappeared without conflict`);
    }
    // Preservation: if mine added a brand-new page not in base or theirs, it stays!
    for (const pid of Object.keys(m.pages) as PageId[]) {
      if (!b.pages[pid] && !t.pages[pid] && !res.result.pages[pid]) {
        throw new Error(`seed ${seed}: mine's new page ${pid} disappeared`);
      }
    }
    // Preservation: if mine added a brand-new component on a surviving page, it stays!
    for (const cid of Object.keys(m.components) as ComponentId[]) {
      if (!b.components[cid] && !t.components[cid]) {
        const pid = componentParentMap(m).get(cid)?.parent.pageId;
        if (pid && res.result.pages[pid] && !res.result.components[cid]) {
          throw new Error(`seed ${seed}: mine's new component ${cid} disappeared`);
        }
      }
    }

    // Apply random answers to conflicts & check remembered answers never re-ask.
    if (res.conflicts.length > 0) {
      const answers: ConflictAnswer[] = res.conflicts.map((c) => ({
        itemKind: c.itemKind,
        itemId: c.itemId,
        field: c.field,
        theirsHash: c.theirsHash,
        answer: rng.chance(0.5) ? "mine" : "theirs",
      }));
      const after = apply(res.result, answers, res.conflicts);
      assertValidApp(after.result, `seed ${seed} apply`);
      const replay = merge(b, m, t, { remembered: answers });
      assertValidApp(replay.result, `seed ${seed} remembered`);
      if (replay.conflicts.length !== 0) {
        throw new Error(`seed ${seed}: remembered answers did not silence ${replay.conflicts.length} conflict(s)`);
      }
    }
  } else if (scenario === 1) {
    // 2. Twenty company releases in a row with ongoing local edits & conflict resolutions!
    let base = makeInitialApp(rng);
    let mine = mutateApp(base, rng, 2);
    const remembered: ConflictAnswer[] = [];

    for (let rel = 1; rel <= 20; rel++) {
      const nextBase = mutateApp(base, rng, rng.int(1, 3));
      if (rng.chance(0.5)) mine = mutateApp(mine, rng, rng.int(1, 2));
      const res = merge(base, mine, nextBase, { remembered });
      assertValidApp(res.result, `seed ${seed} rel ${rel}`);
      mine = res.result;
      if (res.conflicts.length > 0) {
        const ans: ConflictAnswer[] = res.conflicts.map((c) => ({
          itemKind: c.itemKind,
          itemId: c.itemId,
          field: c.field,
          theirsHash: c.theirsHash,
          answer: rng.chance(0.6) ? "mine" : "theirs",
        }));
        const applied = apply(mine, ans, res.conflicts);
        assertValidApp(applied.result, `seed ${seed} rel ${rel} apply`);
        mine = applied.result;
        remembered.push(...applied.applied);
      }
      base = nextBase;
    }
  } else if (scenario === 2) {
    // 3. Two computers updating & editing at different moments -> deterministic tip-merge convergence!
    const v0 = makeInitialApp(rng);
    const tipA = mutateApp(v0, rng, rng.int(1, 4));
    const tipB = mutateApp(v0, rng, rng.int(1, 4));

    // Both computers sort (tipA, tipB) canonically by hash (as Core's `reconcileTips` does) so order of arrival never changes result!
    const hA = semanticHashAppDoc(tipA);
    const hB = semanticHashAppDoc(tipB);
    const [first, second] = hA <= hB ? [tipA, tipB] : [tipB, tipA];

    // Computer 1 receives B after A; Computer 2 receives A after B -> both run merge(v0, first, second)
    const onComp1 = merge(v0, first, second);
    const onComp2 = merge(v0, first, second);
    assertValidApp(onComp1.result, `seed ${seed} two-comp-1`);
    assertValidApp(onComp2.result, `seed ${seed} two-comp-2`);
    if (semanticHashAppDoc(onComp1.result) !== semanticHashAppDoc(onComp2.result)) {
      throw new Error(`seed ${seed}: two computers diverged!`);
    }

    // Also test non-conflicting symmetry: when conflicts === 0 (and no reorder tie-break), merge(v0, A, B) and merge(v0, B, A) agree on every page & component set!
    const ab = merge(v0, tipA, tipB);
    const ba = merge(v0, tipB, tipA);
    assertValidApp(ab.result, `seed ${seed} ab`);
    assertValidApp(ba.result, `seed ${seed} ba`);
    if (ab.conflicts.length === 0 && ba.conflicts.length === 0) {
      const pagesAB = Object.keys(ab.result.pages).sort().join(",");
      const pagesBA = Object.keys(ba.result.pages).sort().join(",");
      const compsAB = Object.keys(ab.result.components).sort().join(",");
      const compsBA = Object.keys(ba.result.components).sort().join(",");
      if (pagesAB !== pagesBA || compsAB !== compsBA) {
        throw new Error(`seed ${seed}: conflict-free symmetry violated: pages(${pagesAB} vs ${pagesBA}) comps(${compsAB} vs ${compsBA})`);
      }
    }
  } else {
    // 4. Non-AppDoc setup items (skills, facts, connections, dictation, schedules, sites)
    const baseItem = {
      id: `item_${seed}`,
      title: "Team Guide",
      url: "https://service.example.com/v1",
      body: "Line A\nLine B\nLine C\nLine D\nLine E",
      tags: ["ops", "core"],
      snippets: [
        { trigger: "hello", expansion: "Hi there" },
        { trigger: "bye", expansion: "See you" },
      ],
    };
    const mutateItem = (src: typeof baseItem) => {
      const copy = structuredClone(src);
      if (rng.chance(0.4)) copy.title = `Guide ${rng.int(1, 9)}`;
      if (rng.chance(0.4)) copy.url = `https://service.example.com/v${rng.int(2, 6)}`;
      if (rng.chance(0.6)) {
        const lines = copy.body.split("\n");
        const idx = rng.int(0, lines.length - 1);
        lines[idx] = `Line ${idx} v${rng.int(1, 9)}`;
        copy.body = lines.join("\n");
      }
      if (rng.chance(0.4)) copy.tags.push(`tag${rng.int(1, 9)}`);
      if (rng.chance(0.4)) copy.snippets.push({ trigger: `tr${rng.int(1, 9)}`, expansion: `Exp ${rng.int(1, 9)}` });
      return copy;
    };
    const mine = mutateItem(baseItem);
    const theirs = mutateItem(baseItem);
    const id1 = merge(baseItem, mine, baseItem, { itemKind: "skill", itemId: baseItem.id });
    const id2 = merge(baseItem, baseItem, theirs, { itemKind: "skill", itemId: baseItem.id });
    if (id1.conflicts.length !== 0 || JSON.stringify(id1.result) !== JSON.stringify(mine)) {
      throw new Error(`seed ${seed}: setup item merge(b,m,b) != m`);
    }
    if (id2.conflicts.length !== 0 || JSON.stringify(id2.result) !== JSON.stringify(theirs)) {
      throw new Error(`seed ${seed}: setup item merge(b,b,t) != t`);
    }
    const m = merge(baseItem, mine, theirs, { itemKind: "skill", itemId: baseItem.id });
    assertWordsClean(words(m.news), `seed ${seed} item words`);
    if (m.conflicts.length > 0) {
      const answers: ConflictAnswer[] = m.conflicts.map((c) => ({
        itemKind: c.itemKind, itemId: c.itemId, field: c.field, theirsHash: c.theirsHash, answer: rng.chance(0.5) ? "mine" : "theirs",
      }));
      const replayed = merge(baseItem, mine, theirs, { itemKind: "skill", itemId: baseItem.id, remembered: answers });
      if (replayed.conflicts.length !== 0) {
        throw new Error(`seed ${seed}: setup item remembered answer did not silence conflict`);
      }
    }
  }
}

// ---------------------------------------------------------------------------
// CLI entry point
// ---------------------------------------------------------------------------

function parseArgs(argv: string[]) {
  let start = 1;
  let rounds = 20_000;
  let singleSeed: number | undefined;
  let verbose = false;
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i]!;
    if (a === "--start" && argv[i + 1]) start = Number(argv[++i]);
    else if (a === "--rounds" && argv[i + 1]) rounds = Number(argv[++i]);
    else if (a === "--seeds" && argv[i + 1]) rounds = Number(argv[++i]);
    else if (a === "--seed" && argv[i + 1]) singleSeed = Number(argv[++i]);
    else if (a === "--verbose") verbose = true;
  }
  return { start, rounds, singleSeed, verbose };
}

const { start, rounds, singleSeed, verbose } = parseArgs(process.argv.slice(2));
const t0 = Date.now();

if (singleSeed !== undefined) {
  for (let sc = 0; sc < 4; sc++) runRound(singleSeed, sc);
  console.log(`PASS seed=${singleSeed} (all 4 scenarios) in ${Date.now() - t0}ms`);
} else {
  let passed = 0;
  for (let i = 0; i < rounds; i++) {
    const seed = start + i;
    // Weighted mix: 50% core 3-way, 15% 20-releases-in-a-row, 20% two-computers, 15% setup items
    const mod = i % 20;
    const scenario = mod < 10 ? 0 : mod < 13 ? 1 : mod < 17 ? 2 : 3;
    try {
      runRound(seed, scenario);
      passed++;
    } catch (err) {
      console.error(`FAIL seed=${seed} scenario=${scenario}:`, err);
      process.exit(1);
    }
    if (verbose && (i + 1) % 2000 === 0) {
      console.log(`... ${i + 1}/${rounds} rounds passed (${Date.now() - t0}ms)`);
    }
  }
  console.log(`PASS ${passed}/${rounds} rounds in ${Date.now() - t0}ms (start=${start})`);
}
