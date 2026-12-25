# Studio team updates

Design draft, 12 Dec 2026. This is the long-range design that follows the first slice in `first-slice.md`. Nothing here is part of that slice or rolled out. It covers per-App Git upstreams, team publishing and updates for Apps. Helm is one agent, so there are no separate roles to publish.

## Decisions

1. Each person has one Main chat. Side chats branch from it for focused work and archive when their task lands. Main stays the chat default.
2. Apps are Git items with their own upstream on Hub. A personal fork appears on first edit. Team updates arrive as notices and wait for the person to review them before anything applies.
3. Authority never changes silently. An update that widens tools, servers, write actions or approval rules becomes a decision for the owner.

## Git model

An item is an App.

```
apps/<appId>/
  app.json   the single App document
```

An App stays one document with its pages, queries, actions and approval settings, exactly as `first-slice.md` defines it. Ids inside it are stable, which lets merges match pages, components and actions across versions.

- Hub hosts one upstream per item at `/git/items/apps/<id>.git`. Pushing to an upstream follows the existing org push rule (`packages/hub/src/routes/git.ts:163`). Members can push unless `orgRepoWritable` is off, and then only Hub admins can.
- The pod keeps a local clone of each installed item. The first edit creates a local branch `mine`, backed up to `/git/users/<userId>/items/...`. The fork records `baseSha`, the last upstream commit it accepted.
- An App keeps three versions apart. Drafts are local work, the local published version is what Live runs, and the team version is the upstream head. Team publishing pushes the local published version and never a draft.
- SQLite stays the runtime copy. Saving or accepting an update writes Git first and then materializes into the app store through the existing upserts.
- Items never pass through the automation workspace pull with `-X ours` (`packages/daemon/src/automations/store.ts:442`) or through `publishToShared`. Both expect automation manifests, and the merge drops upstream edits on conflict without telling anyone.

### Update flow

1. The Hub sync tick fetches each item and compares the upstream head with `baseSha`. It fetches only and never merges.
2. A notice appears on the item, for example "Team update for Orientations, 5 changes". Nothing applies until the person opens the review and accepts. A person may opt an item into applying clean updates, and authority changes still wait.
3. The review groups changes as **Will change**, **Will combine with yours**, **Needs you** and **Needs approval**. Wording comes from deterministic property labels. A model only polishes the summary sentence.
4. Merging runs per property. JSON keys merge by key and lists merge by stable id. The validator then runs on the merged document, which catches edits that merge cleanly one by one but break together.
5. Each conflict appears in context with the current value, the team value and one suggested blend. Helm drafts the blends. The person picks one.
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
- App actions run with the viewer's own MCP credentials and policy. Publishing an App never shares anyone's secrets.

## What exists and what changes

| Area | Today | Change |
|---|---|---|
| Hub Git | One personal and one org repo per Hub (`packages/hub/src/routes/git.ts:10`). Org push follows `orgRepoWritable` (`git.ts:163`) | Add per-item upstreams under the same push rule and per-user fork backups |
| Pod sync | Pull merges with `-X ours` (`packages/daemon/src/automations/store.ts:442`) | Automations keep it. Items fetch only and merge per property in the daemon |
| Sidebar | Web Apps setting (`packages/protocol/src/browser-workspace.ts:5`) in `apps/desktop/src/components/SidebarNav.tsx:520` | Shows Sites and Apps as separate groups |
| Models | Luna and Terra in the catalog (`packages/protocol/src/models.ts:51`) | Add a speed setting beside effort |

## Sequence after the first slice

- **Team publishing.** Per-item App upstreams under the org push rule, fork on first edit, update notices and reviewed apply. Conflicts offer Keep mine or Take team.
- **Assisted merge.** Property merge with post-merge validation, contextual conflict cards with a suggested blend, authority decisions, locked rules, link checks and per-property undo.
- **Members.** Proposals from forks and per-item maintainers.

## Open questions

- Per-user fork backups could mean many small repos. Refs inside the existing personal repo would be lighter, at the cost of coarser auth.
- When Helm runs on a custom ACP harness, who drafts blends? A fixed fallback to the pod flagship seems simplest.
- Should a declined authority change expire after some period so the person sees it again?
