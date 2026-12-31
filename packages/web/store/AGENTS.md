# Store (inboxStore)

How server data reaches a surface, on web and phone. Paths are relative to `packages/web` unless they start with `convex/`, `docs/` or `packages/`.

## Local-first is the law

**Every piece of server data a surface renders lives in the store, and the surface reads the store.** A live Convex query is a *feeder*, never a render source: it subscribes in a hook, hands each push to `syncTable`, and the component paints from `useTrackedStore` / `useCollectionRows` / `useWorkspaceCollection` synchronously — a populated cache is the ordinary first paint, and a skeleton is only honest for a genuinely cold cache (`!ready && rows.length === 0`). Never gate paint on `result === undefined` when the store could already hold the answer.

**No Convex answer is rendered without going through the store.** This is a hard rule for web and phone, and `lib/__tests__/directSubscription.ratchet.test.ts` fails a new `useQuery`, `useQueryNoThrow`, `usePaginatedQuery` or `useQueries` anywhere but in a feeder hook. A subscription read straight into render starts empty on every mount, so a surface that has drawn its data before still shows a skeleton. There are two ways to read the server:

- **The answer is rows of a collection:** feed it from a hook in `hooks/` and draw from the store.
- **The answer has no collection of its own** (a card's facts, a breakdown, a name lookup): `useStoredQuery` (`hooks/useStoredQuery.ts`). It keeps the answer in `queryAnswers`, on disk and capped, keyed by workspace, query and arguments, and paints it on the first frame the next time. `data` is undefined only when this device has never had an answer. A held answer can be old, so anything that acts on one (starts a generation, asks for a refetch) waits for `live`. When the same row also sits in a collection, read the live answer first, then the collection, then the held answer. Pass `keep: false` when the collection already holds the row. A query whose answer or arguments hold a key (a gate key, an invite code), or that says what the viewer may do, is read live only, with `useQueryNoThrow` and an allowlist line. A one-shot fetch that lands in the store later checks `syncLogFloorEpoch` and the account first, as `useAddressedPrefetch` does, so an answer never lands in the next account's store.

A list that opens into detail sends what its cards draw with the list (`orgProposals.list` carries the changes of open proposals), and `useAddressedPrefetch` fetches what the newest messages of the top conversations refer to, so opening a conversation starts no load. A line such as "Loading suggestions" is never the answer: draw what the store holds, and nothing where it holds nothing.

A file stays on the guard's allowlist only when a held answer would be wrong (live presence, whether a machine is reachable, a preview of a consequential act, secrets, search, a signed-out page), and its line says which.

**Every fact has exactly one home in the store.** A field, a membership, a count: it is written in one place, and every other surface that needs it derives it from there at read time. Never keep a second writable copy (the same field on two collections, a list that repeats membership a row flag already holds, a derived twin stored beside its raw field, a component's local mirror of a row) and keep the copies in step by writing both. Copies drift the moment two feeders, two locks or two readers disagree about which one is current, and each drift costs a bespoke reconciler to paper over. When two queries return the same fact, feed both into the one home. When a surface needs a filtered or joined view, write a selector over the home, not a new key. If you find an existing duplicate, collapse it rather than add a sync between the copies.

**Adding a synced collection is ONE registration** in `store/clientSyncRegistry.ts` — persistence, hydration phase, `sync` opts (`isDelta` for windowed/paged channels, snapshot for a query that returns the complete visible set), `indexes`, and `feeds` (the query names that feed it), plus the key's scope in `DATA_SCOPE` (`store/clientSyncRegistry.scope.ts`: `workspace`, `team`, `viewer` or `entity`; a missing one is a compile error). A `workspace` or `team` key is read only through `useWorkspaceCollection` or its named selector (`windowOrgTree`, `teamMembersOf`, `teamInboxIdsOf`), which the workspace-enumeration guard enforces. From that entry the Dexie schema, the sync defaults, the `{}` at boot, the typed store slot, the workspace-enumeration guard and the feed-leakage guard all derive. Then bump `CACHE_SCHEMA_VERSION` (`store/idbCache.ts`) — the signature test tells you when. Feeder: `useSyncCollection(key, api.x.y, args)` (`hooks/useSyncCollection.ts`), or a bespoke `useSync*` hook when a payload fans out. Reader: `useCollectionRows(key, { where, sig, sort })` — subscribe to a signature of the fields you render, never the raw collection ref.

**Registering a `feed` is a promise:** a source-level test (`lib/__tests__/registeredFeeds.guard.test.ts`) fails any file under `app/` or `components/` that subscribes to a registered feed query directly. If it fails on your code, the fix is to read the store and mount the feeder — not to widen the allowlist. Writes are `action()`s that patch the row on the draft and ride a named dispatch side effect (`convex/dispatch.ts`) to the real mutation; a `localFirst` collection then protects the field until the server echoes it.

Every user-visible mutation renders from the local store synchronously — the UI must never wait on a server round-trip to show the result of a user action. The optimistic write happens in the `action()` draft; the server echo reconciles afterward through the sync/pending machinery. For **creates**, write a stub row keyed by a non-Convex id and let the collection's `altKey` config supersede it when the server row syncs back (`beginOptimisticSession`, `createBucket`, `assignSessionToBucket` are the canonical examples). If a feature seems to need an await-then-render flow, it is modeled wrong — restructure it as draft + side effect. `asyncAction` exists so a *caller* can await the server result (e.g. a real id for follow-up writes), never so the UI can.

**The store already provides optimism.** Update the draft through `action()` / `asyncAction()` and render from the store. Do not add parallel optimistic state, timers, reconciliation effects, or handwritten pending locks. Check the existing action and sync paths first; fix a bypass there. Any exception needs a concrete limitation of the default path, not an assumption that optimism must be implemented again.

All store mutations go through `mutativeMiddleware`. Default to `action()` for new functions. Only use raw `set()` for ephemeral UI gestures (modal open/close, palette toggle) that don't touch shared state.

## One window syncs, the rest replicate (sync host)

Exactly one window per origin is the elected sync host (Web Locks; `store/syncReplication.ts`). It mounts the global feeders and owns IDB write-through; every other window is a follower — global feeders skipped (gated on `syncRole`), shared slice applied from the host's BroadcastChannel stream, its own optimistic writes offered back as muts. Full design: `docs/architecture/sync-host.md`.

- **Every registry key is classified** in `REPLICATION_CLASSIFICATION` (`store/clientSyncRegistry.ts`) — adding a registry key without classifying it is a compile error. `pending` never replicates; per-window paging/arrangement keys stay `local`.
- **A global feeder must gate on the role**: mount it inside `HostFeeders` (DashboardLayout) or skip its query via `useIsSyncHost()`. Per-view queries (a conversation's messages, a doc body) never gate.
- **Replicated data enters only through `syncTable`/the store's sync actions** (`applyUpdatesToStore`), so pending protection and merge policies behave as if the rows came from Convex. Never apply replication by raw assignment.
- Followers keep their own dispatch + outbox (writes are unchanged) and never stamp sync-log acks (`syncMeta` replicates from the host).

## Decorators

- `action(fn)` — mutative draft + IDB persistence + server dispatch. The return value of fn flows back to the caller AND to the server as `result`. Default choice.
- `sync(fn)` — mutative draft + IDB persistence, no server dispatch. Use for incoming data sync and local-only bookkeeping.
- Raw `set()` — only for ephemeral state that doesn't need persistence or drafts (modal toggles, transient flags).

Never use raw `set()` to modify `sessions`, `conversations`, `clientState`, `tasks`, `docs`, or `plans`.

**A draft never outlives its action.** When an action commits, mutative revokes every proxy its draft handed out, and the next read of one throws "Cannot perform 'get' on a proxy that has been revoked". A proxy escapes two ways. It is copied into a synced collection, which is frozen whole, so finalize never swaps it out: build the replacement from the plain table, never by spreading the draft (`replayOntoPush` in orgSlice). Or a module-level memo keeps it. A memo keyed by input identity is safe, because a proxy key never matches a committed object again. A memo keyed by value signatures is not: the next caller whose signature matches gets the draft's rows (an action's `computeVisualOrder(this)` filled `placeInboxRows`' memo and the sidebar crashed on it). A selector that memoizes on signatures places over `current(draft)` when handed a draft, as `placeInboxRows` does.

## Sync

All incoming data goes through `syncTable(field, data, opts?)`. Don't create per-table sync functions: register the table in `CLIENT_SYNC_REGISTRY` (`store/clientSyncRegistry.ts`, above). inboxStore's `SYNC_REGISTRY` spreads those defaults and only adds store-internal opts (transforms, merge functions, normalize) per key.

- `kind: "collection"` — keyed by `_id`, runs pending filter
- `kind: "singleton"` — single object with merge strategies
- `kind: "list"` — raw array, replaces wholesale
- `kind: "scalar"` — primitive value

Merge strategies for singletons: `"replace"`, `"local_wins"`, `"set_union"`, `"deep_merge"`, or nested `Record<string, MergeSpec>`.

Use `syncRecord(field, id, record)` for single-record updates within a collection.

## Reading state in components

Use `useTrackedStore` — declare deps (what triggers re-renders), access the full state:

```ts
const s = useTrackedStore([
  s => s.messages[id],
  s => s.sessions[id],
  s => s.conversations[id],
]);
// Full state access — read any field, call any getter
const meta = s.conversations[id] ?? s.sessions[id];
const messages = s.messages[id] ?? [];
```

- One subscription per component instead of N separate `useInboxStore(selector)` calls.
- Deps control re-renders (compared via `Object.is` on return values). Non-dep fields may be stale between re-renders — add to deps if freshness matters.
- For non-React code (event handlers, callbacks), use `useInboxStore.getState()` or the `store` proxy directly.

**Never subscribe an always-mounted component to a whole high-churn collection (`s => s.sessions`) or whole row (`s => s.sessions[id]`).** The store is a mutative draft, so any field change on any row hands back a new collection/row ref — with ~1s liveness heartbeats across N live sessions that ref flips constantly and re-renders you on every tick, even though `updated_at`/`last_heartbeat`/a streamed `message_count` changed nothing you show. (This pegged the inbox sidebar at ~70% idle main-thread.) Instead subscribe to a **wake signature** of just the fields you branch on — `store/wakeSig.ts`: `makeCollectionSig(project)` for a collection (the sidebar uses `sessionsWakeSig`), `rowSigExcluding(row, deny)` for one row (`useConversationMessages`). The body still reads the raw field for data; the signature only gates re-renders. Pair it with `useCoarseNow` for anything **time-driven** (a relative clock, a TTL-based reclassification) — that's not a field change, so a signature alone would freeze it.

## Derived/enriched fields are snapshots — derive them live (`lib/liveEntities`)

Convex queries return records enriched with **derived/joined** fields: `task.assignee_info` (from `assignee`), `plan.progress` (from task statuses), `plan.tasks` (embedded snapshot), `doc.display_title` (from `content`). These are **snapshots** — an optimistic store write to the underlying *raw* field (e.g. `updateTask` sets `task.assignee`) does NOT update the derived twin until the server round-trips. Binding a derived field straight off a server query is the root of "the change isn't instant" bugs.

**Default: never store-and-protect a derived object field; derive it at render** via `lib/liveEntities`:
- `resolveAssigneeInfo(assignee, fallback, teamMembers, currentUser)` — avatar/name from the live roster.
- `computePlanProgress(tasks)` — progress counts from a live task list.
- `mergeLiveTasks(snapshotTasks, storeTasks, teamMembers, currentUser)` — overlay live store tasks onto a server snapshot (e.g. `plan.tasks`), preserving server-only fields and re-deriving `assignee_info`. Memo-stable (returns the same row ref when nothing diverged).

Why not store the derived value optimistically: field-protection reconciles by `===`, so an optimistic **object** never matches the server's re-enriched object and freezes forever. Why not auto-derive in `syncTable`: a `config.transform` bypasses the no-change early-return and re-pushes the whole collection on every no-op sync (jank). String-valued derived fields (e.g. `display_title`) are the exception — they reconcile cleanly, so deriving them on an optimistic write is fine.

## List rows are thin; heavy fields live in detail collections (`lib/detailRows`)

A list row holds what a list draws. The fields only an opened object draws live in a detail collection keyed by the same id, which holds a row only for what a surface opened: `docs` and `docDetails`, `tasks` and `taskComments` (a task's comment thread), `pullRequests` and `pullRequestDetails` (files with their patches, commits, checks). On one account those two fields were 43% of every window's store.

- **A `tasks` row never has `comments`, and a `pullRequests` row never has `files`, `commits` or `checks`.** The task lists (`webList`, `webListPaginated`) send only `comment_count`, and `webGetByIds` sends the thread, which the sync log refetches when a comment moves the row's `last_comment_at`; pull request rows carry their detail on every push. `syncTable` and `syncRecord` take a detail off on the way in (`DETAIL_SPLITS` in `store/inboxStore.ts`) and use it to refresh a detail row the store already holds. Read a thread with `useTaskComments(taskId)`, and a pull request with `usePullRequest` (the row with its detail laid on) or `usePullRequestDetail(id)`.
- **The surface that shows the detail feeds it:** `useSyncTaskDetail` (a task's page or inline thread), `useSyncTaskThreads` (a list that reads many threads at once, as the line does for its problems' notes), `useSyncPullRequest` (the PR page) and `useSyncPullRequestDetail` (an expanded card; `components/pr/PullRequestFiles` mounts it). A new surface that needs the detail mounts one of these; it never puts the field back on the list row.
- **A detail collection is capped while the window lives, not only at boot** (`DETAIL_ROW_CAPS`; the store evicts the least recently opened row past the cap on every insert). A mounted reader pins its row (`useTaskComments`, `usePullRequestDetail`, `useSyncTaskThreads`), and a pinned row is never evicted. Read a detail through those hooks so what is on screen stays held; a raw read of the collection is not pinned and can lose its row.
- **A new heavy field joins a detail collection, not a list row.** `bun perf/detailRowsSize.ts` (from `packages/web`) prints what the two lists weigh at a real account's size.

## Dev console access

Every build, dev and prod, exposes the store as `window.__inboxStore` (end of `store/inboxStore.ts`). Use it from the browser console (or `cast browser eval` when verifying) to inspect state or drive flows that have no URL of their own — e.g. fire an in-app deep-link to a message:

```js
__inboxStore.getState().sessions            // inspect
__inboxStore.getState().requestNavigate("<session key>", { scrollToMessageId: "<message _id>" })
__navLog()                                  // audit trail of every view change (and blocked attempts)
```

Raw `setState` writes to `currentSessionId`/`pendingNavigateId` are reverted by the view-motion guard (`store/viewNav.ts`): every change of the visible conversation must declare a source, and machine-initiated sources can't move the view mid-session. If a "random session jump" is ever reported, read `__navLog()` first — it names the writer.
