# Studio roles and updates

Design draft, 12 Dec 2026. This is the long-range design that follows the first slice in `first-slice.md`. Nothing here is part of that slice or rolled out. It covers roles, per-item Git upstreams, team publishing and updates for Apps and roles.

Model names below are in-product defaults that a person can change per role. They describe how Helm runs its roles and say nothing about which person or model builds this work.

## Decisions

1. Each person has one Main chat. Side chats branch from it for focused work and archive when their task lands. Main stays the chat default.
2. Router owns incoming events. It runs GPT-6 Luna at low effort and becomes the catch-all target. Main sees only what Router hands it.
3. Browser drives the browser with the existing snapshot and action tools. It runs GPT-6.1 Terra on the fast setting the person asked for. Fast is a speed setting and reasoning effort stays a separate choice on the same card. Other roles ask Browser through a handoff, and exclusivity is a default the person can switch off.
4. App Builder edits Apps through Studio's typed ops and nothing else, one App per session. Engineer is today's Builder pack under a clearer name and keeps repos, branches and PRs.
5. Every role is editable in Settings. Starter roles ship with Hub upstreams. Custom roles stay personal until someone publishes them.
6. Apps and roles are Git items with their own upstream on Hub. A personal fork appears on first edit. Team updates arrive as notices and wait for the person to review them before anything applies.
7. Authority never changes silently. An update that widens tools, servers, write actions or approval rules becomes a decision for the owner.
8. Existing roles and tool grants are preserved. Migration renames labels and adds packs, and never rewrites or narrows what a person already set.

## Roles

| Role | Default model | Owns | Default reach |
|---|---|---|---|
| Main | Pod flagship (Opus 5.5, high) | The person's conversation, side chats, delegation | All MCP servers. Existing grants stay as they are |
| Router | GPT-6 Luna, low effort | Slack, GitHub, webhook and internal events | Tasks, threads, `helm_thread_send`, read-only MCP |
| Browser | GPT-6.1 Terra, fast setting | Tabs, snapshots, clicks, forms | `browser.*`, exclusive by default on new seeds |
| App Builder | Pod flagship, high | One App per session | `studio.*` for the open App, connection metadata reads |
| Engineer | Pod flagship, xhigh | Code, branches, PRs | Today's Builder tools and policy |

Luna and Terra need an OpenAI key or the Hub proxy. Without either, the role uses the pod's default model and its card says so in one line. The catalog has no fast option today (`packages/protocol/src/models.ts:51`), so the role config gains a speed field beside effort. Router applies explicit routing rules first and calls Luna only for events no rule matches.

### Keeping config small

- A role card shows name, model with speed and effort, what the role may touch as plain toggles, and who it hears from. Policy rules sit under Advanced.
- A property that differs from the team version carries a small dot and a "Use team version" link.
- A new role starts from a starter or from one sentence such as "answer billing questions in #billing". Main drafts it and the person confirms.
- Existing custom agents keep their ids, slugs, prompts, tools and policies. They become personal roles with no upstream.

### Quiet work and approvals

- Router and Browser work in the background. Their runs appear in Main as one collapsed line, for example "Router sent 3 #support messages to Support", which expands to the run.
- Approvals appear in Main as a decision card and in the Inbox. Quiet Time behaves as it does today.
- Sessions a role opens, such as an App Builder edit or a Browser task, appear as side chats under Main and archive through the existing `autoArchiveSideChats` flag.

## Git model

An item is an App or a role.

```
apps/<appId>/              roles/<slug>/
  app.json   the single App document     role.json
                                         instructions.md
                                         policy.json
```

An App stays one document with its pages, queries, actions and approval settings, exactly as `first-slice.md` defines it. Ids inside it are stable, which lets merges match pages, components and actions across versions.

- Hub hosts one upstream per item at `/git/items/apps/<id>.git` and `/git/items/roles/<slug>.git`. Pushing to an upstream follows the existing org push rule (`packages/hub/src/routes/git.ts:163`). Members can push unless `orgRepoWritable` is off, and then only Hub admins can.
- The pod keeps a local clone of each installed item. The first edit creates a local branch `mine`, backed up to `/git/users/<userId>/items/...`. The fork records `baseSha`, the last upstream commit it accepted.
- An App keeps three versions apart. Drafts are local work, the local published version is what Live runs, and the team version is the upstream head. Team publishing pushes the local published version and never a draft.
- SQLite stays the runtime copy. Saving or accepting an update writes Git first and then materializes into `agent_roles` or the app store through the existing upserts.
- Items never pass through the automation workspace pull with `-X ours` (`packages/daemon/src/automations/store.ts:442`) or through `publishToShared`. Both expect automation manifests, and the merge drops upstream edits on conflict without telling anyone.

### Update flow

1. The Hub sync tick fetches each item and compares the upstream head with `baseSha`. It fetches only and never merges.
2. A notice appears on the item, for example "Team update for Orientations, 5 changes". Nothing applies until the person opens the review and accepts. A person may opt an item into applying clean updates, and authority changes still wait.
3. The review groups changes as **Will change**, **Will combine with yours**, **Needs you** and **Needs approval**. Wording comes from deterministic property labels. A model only polishes the summary sentence.
4. Merging runs per property. JSON keys merge by key, lists merge by stable id, and `instructions.md` merges by paragraph. The validator then runs on the merged document, which catches edits that merge cleanly one by one but break together.
5. Each conflict appears in context with the current value, the team value and one suggested blend. App Builder drafts blends for Apps and Main drafts them for roles. The person picks one.
6. Accepting creates a merge commit on `mine` and a new draft. The local published version moves only when the person publishes. Undo reverts that commit or a single property.

## Worked example

The Orientations App from the first slice sits at team v3. A maintainer publishes v4. An ops admin has a fork with local edits.

| Property | Team v3 | Team v4 | Admin's copy | Outcome |
|---|---|---|---|---|
| Home title | Orientations | Upcoming orientations | Orientations | Team value applies |
| Roll call columns | Name, Status | adds Region | adds Phone | Both columns kept |
| Contact query fields | id, name, email, phone_number | drops phone_number | unchanged | Needs you, together with the Phone column |
| Remove applicant row action | absent | calls `scrubber_orientation_sessions_remove_applicant` | absent | Needs approval. The admin declines |
| "Past sessions" page | linked from Home | removed | admin added a link to it from Roll call | Needs you. The page would be unreachable |

The contact query and the Phone column merge cleanly on their own. Together they leave the admin's Phone column bound to a field the query no longer reads, so the validator raises one conflict covering both. The card reads "Your Phone column shows phone numbers on Roll call. The team version stops loading phone numbers on this page to limit personal data." Options are Drop my Phone column, Keep phone numbers in my copy, or the suggested blend that removes the column and keeps the `tel:` link on the contact detail the admin opens.

The declined Remove applicant action renders hidden in Live and disabled in Edit with "Not enabled on your copy". The fork records the decline against that action's content hash and asks again only when the action changes.

The admin keeps the Past sessions page in their copy. Studio still alerts on it until a link from Home reaches it again, and the admin adds one.

## Authority

- Members propose changes from their fork. A proposal is a branch on the upstream that maintainers review in the same preview.
- Widening authority always becomes a decision. That covers new tools, MCP servers, write actions, looser verdicts and removed deny rules. Narrowing applies like any other reviewed change.
- Maintainers can lock a policy rule upstream. Locked rules survive every merge and forks cannot delete them. Settings shows a lock with the maintainer's reason.
- Cross-App links use stable ids such as `app:<appId>/page:<pageId>`. Every merge runs a link check against the installed versions. A link grants no authority, and the target opens under its own policy.
- App actions run with the viewer's own MCP credentials and role policy. Publishing an App never shares anyone's secrets.

## What exists and what changes

| Area | Today | Change |
|---|---|---|
| Roles | SQLite rows on the mesh op log, packs seeded by slug (`packages/core/src/repositories/roles.ts:181`, `packages/protocol/src/role-packs.ts:194`) | Add Router, Browser, App Builder and Engineer packs. Add item id, `baseSha` and locked rules. Back each role with a Git folder |
| Main seed | Includes `browser.*` (`packages/protocol/src/role-packs.ts:198`) | New seeds drop `browser.*` when Browser is exclusive. Existing Mains keep it until the person turns on exclusivity |
| Builder pack | Engineering prompt under slug `builder` (`packages/protocol/src/role-packs.ts:83`). Orchestrator prompt routes to "Builder" (`role-packs.ts:63`) | New installs get `engineer`. Existing `builder` rows keep their slug and tools, show as Engineer and keep `@builder` as an alias |
| Default agent | One setting drives both chat default and the catch-all rule (`packages/core/src/core.ts:569`, `packages/protocol/src/events.ts:47`) | Split into chat default (Main) and event default (Router) |
| Hub Git | One personal and one org repo per Hub (`packages/hub/src/routes/git.ts:10`). Org push follows `orgRepoWritable` (`git.ts:163`) | Add per-item upstreams under the same push rule and per-user fork backups |
| Pod sync | Pull merges with `-X ours` (`packages/daemon/src/automations/store.ts:442`) | Automations keep it. Items fetch only and merge per property in the daemon |
| Master Template | Agents created once by slug and never updated (`packages/daemon/src/hub/template.ts:322`) | Template lists item ids. Install clones the upstream and updates follow the item flow |
| Sidebar | Web Apps setting (`packages/protocol/src/browser-workspace.ts:5`) in `apps/desktop/src/components/SidebarNav.tsx:520` | Shows Sites and Apps as separate groups |
| Settings agents | Agent form with starter packs (`apps/desktop/src/components/AgentForm.tsx:280`) | Becomes the role card with team-version dots and Advanced |
| Approvals | Decision cards and Inbox with Quiet Time (`apps/desktop/src/components/DecisionCard.tsx`, `apps/desktop/src/views/InboxView.tsx`) | Add an "update needs approval" decision kind |
| Handoffs | `helm_handoff`, `helm_thread_send` and `helm_thread_branch` (`packages/daemon/src/agents/tools.ts`) | Reused for Router, Browser and App Builder sessions |
| Browser | `helm_browser_*` including takeover (`tools.ts:686`, `:754`), Playwright pod (`packages/daemon/src/browser/playwright-pod.ts:60`) | Browser pack owns these by default on new seeds |
| Models | Luna and Terra in the catalog (`packages/protocol/src/models.ts:51`) | Add a per-role speed setting beside effort |

## Sequence after the first slice

- **Team publishing.** Per-item App upstreams under the org push rule, fork on first edit, update notices and reviewed apply. Conflicts offer Keep mine or Take team.
- **Roles.** Router, Browser, App Builder and Engineer packs, the chat and event default split and the role card. Existing roles and grants carry over unchanged.
- **Assisted merge.** Property merge with post-merge validation, contextual conflict cards with a suggested blend, authority decisions, locked rules, link checks and per-property undo.
- **Members.** Proposals from forks and per-item maintainers.

## Open questions

- Per-user fork backups could mean many small repos. Refs inside the existing personal repo would be lighter, at the cost of coarser auth.
- When Main is a custom ACP harness, who drafts role blends? A fixed fallback to the pod flagship seems simplest.
- Should a declined authority change expire after some period so the person sees it again?
