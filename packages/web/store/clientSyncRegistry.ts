import { DISPATCHABLE_CONVERSATION_FIELDS } from "@codecast/shared/contracts";
import { CHAT_SYNC_COLLECTIONS } from "./clientSyncRegistry.chat";
import { FLOW_SYNC_COLLECTIONS } from "./clientSyncRegistry.flows";
import { OPS_SYNC_COLLECTIONS } from "./clientSyncRegistry.ops";
import { LIVE_SYNC_COLLECTIONS } from "./clientSyncRegistry.live";
import { DATA_SYNC_COLLECTIONS } from "./clientSyncRegistry.data";
import { ORG_SYNC_COLLECTIONS } from "./clientSyncRegistry.org";
import { POOL_SYNC_COLLECTIONS } from "./clientSyncRegistry.pool";
import { RECAP_SYNC_COLLECTIONS } from "./clientSyncRegistry.recap";
import { SETTINGS_SYNC_SINGLETONS } from "./clientSyncRegistry.settings";
import { DATA_SCOPE } from "./clientSyncRegistry.scope";
import { thinPullRequestRow, thinTaskRow } from "../lib/detailRows";
import type { PriorityRow } from "@codecast/shared/contracts/priorities";

type ObjectFieldOf<T> = { [K in keyof T]-?: NonNullable<T[K]> extends object ? K : never }[keyof T];
/** Each object a priority row joins (items, steps, counts, sessions, call_items, progress, and progress_history, which only `show` sends), typed over the row: a new object field fails the typecheck until it is listed here, and so a deep field. */
export const PRIORITY_OBJECT_FIELDS: Record<ObjectFieldOf<PriorityRow>, true> = { items: true, steps: true, counts: true, sessions: true, call_items: true, progress: true, progress_history: true };
export { DATA_SCOPE, EPHEMERAL_SLOT_SCOPE, SCOPED_READ_KEYS, type DataScope } from "./clientSyncRegistry.scope";

export type PersistenceKind = "collection" | "meta";
export type DispatchTableKind = "collection" | "singleton";
export type HydrationPhase = "critical" | "deferred";
export type HydrationMerge = "shape" | "fill";

// The data-only subset of inboxStore's SyncOpts. Registered here so ONE entry
// is the whole registration of a synced collection: how it syncs, how it
// persists, how it hydrates, how it's indexed on disk. Store-internal opts
// (transforms, merge functions, normalize) stay in inboxStore's SYNC_REGISTRY,
// which spreads these defaults first and overrides per key.
export type RegistrySyncOpts = {
  kind?: "collection" | "singleton" | "list" | "scalar";
  // A localFirst list's row identity, the field its locks name a row by
  // (default `_id`). Set it when an optimistic row carries a stub `_id` but
  // shares a natural key with the server row (a bookmark's message_id).
  rowKey?: string;
  // Delta overlay: absence in a payload means "unchanged", never "deleted".
  // Right for every windowed/paged list channel; wrong for a query that
  // returns the COMPLETE visible set (there, absence means removed).
  isDelta?: boolean;
  // Optimistic stubs carry this field with their own stub id; the server row
  // that arrives with the same value supersedes the stub.
  altKey?: string;
  keepSelected?: string;
  ignoreFields?: string[];
  // Server-joined object fields (recomputed without a scalar change on the
  // row) the identity reuse compares by content — see the engine's SyncOpts.
  deepFields?: string[];
  preserveFields?: string[];
  // A row a push carries lifts its own exclude tombstone, so a row removed
  // locally (a room left, a call cleared) comes back once the server lists it
  // again. Set it where the server's word on readability outranks a local
  // removal; elsewhere a tombstone holds until the server stops sending the row.
  incomingLiftsExcludes?: boolean;
};

export type ClientSyncRegistryEntry = {
  persistence?: {
    kind: PersistenceKind;
    key: string;
    perWindow?: boolean;
    // A collection's liveness fields: server-derived counters and clocks
    // that move on every message, model call or heartbeat. A row whose
    // change touches only these reaches disk on the slow liveness flush
    // (idbCache), not once per change.
    liveFields?: readonly string[];
    // A meta key's liveFields may be dotted paths into nested rows
    // ("people.counts"), and its list rows are matched in any order by this
    // field: one for every list, or one per list path ({ people: "user_id" }),
    // `_id` where none is named.
    rowKey?: string | Readonly<Record<string, string>>;
  };
  // How the collection syncs (see RegistrySyncOpts). Omit for meta keys.
  sync?: RegistrySyncOpts;
  // Dexie index spec for a persisted collection. Default "_id". Secondary
  // indexes ("_id, channel_id") let a slice be read off disk without a scan.
  // The on-disk schema is DERIVED from these — adding a collection or an index
  // here is the whole schema change (then bump CACHE_SCHEMA_VERSION).
  indexes?: string;
  // The Convex queries that FEED this key ("agentTasks.webList"). Registering
  // one is a promise that components render from the store, not from the
  // query: a source-level test fails any component/app file that subscribes
  // to a registered feed directly. Only the sync hook may.
  feeds?: readonly string[];
  // Convex modules whose public mutations write the server rows this key
  // mirrors, beyond the modules of its feeds ("teams", "orgSplit"). A
  // localFirst key declares feeds or writers: the store-action guard
  // (lib/__tests__/storeActionMutations.guard.test.ts) reads both, and fails a
  // surface that calls such a mutation past the store action owning the write.
  writtenBy?: readonly string[];
  // Boot hydration is automatic for every persisted key — registering a
  // persistence entry IS the permission to load AND save. This field only
  // tunes it, never gates it:
  //   phase "critical" (default) — applied in the first hydrate pass, before
  //     first paint; "deferred" — applied a tick later (heavy list-view data).
  //   merge "shape" (default) — objects union (cache as floor, live wins
  //     per key), arrays fill only an empty slot, scalars replace; "fill" —
  //     only lands while the store slot is still null (live-synced singletons
  //     a stale cache must never clobber).
  //   "manual" — the hydration block consumes the cached value with bespoke
  //     logic (excluded from the derived apply lists).
  hydration?: { phase?: HydrationPhase; merge?: HydrationMerge } | "manual";
  localFirst?: boolean;
  dispatchTable?: {
    table: string;
    kind: DispatchTableKind;
    // When set, ONLY these fields dispatch — for a store key that is a
    // client-side projection of another table (sessions → conversations),
    // where most fields are server-derived enrichment that must never be
    // patched back, but a few user-gesture fields are real server state.
    fields?: readonly string[];
  };
  dispatchFieldTable?: string;
  // Per-row validity for a persisted collection. Rows failing this are dropped
  // (and removed from disk) at cache hydration and refused by detail-record
  // writes. Guards against foreign documents persisted under the wrong
  // collection — e.g. a conversation once stored as a task by a table-blind
  // webGetTaskDetail lingers in the never-pruned cache forever as a phantom
  // task that 404s when opened.
  validRow?: (row: any) => boolean;
  // Whether a held row belongs in a LIST of this collection. The list channels
  // drop soft-deleted rows on the server, but the sync log and the byIds
  // fetch deliver them with their soft-delete stamp (an archived doc carries
  // archived_at), because the undo's tombstone check and the row's own page
  // need that state. Enumeration (useWorkspaceCollection) applies this rule,
  // so every list reader hides such a row while the store keeps it.
  listed?: (row: any) => boolean;
  // Fields on a localFirst collection that auto pending protection must skip
  // (see RegistryEntry.unprotectedFields in @platform/engine). For an
  // append-stream field the optimistic local value contains stub content the
  // server echo can never match, so a field lock would freeze it forever;
  // the optimistic write renders until the server's authoritative set
  // reconciles it. Stale locks on these fields are dropped at hydration.
  unprotectedFields?: readonly string[];
  // Trim a persisted row as it is hydrated into memory. The list channels for a
  // collection may have shipped fields an older client version cached forever
  // (docs once carried full `content` — 115MB in memory / 125MB on disk for
  // 14k docs), and this is the one place every cached row passes through. The
  // trimmed row replaces the cached one on the next natural persist.
  hydrateRow?: (row: any, ctx: { pending: Record<string, any> }) => any;
};

export const CLIENT_SYNC_REGISTRY = {
  repoBrowse: {
    persistence: { kind: "collection", key: "repoBrowse", perWindow: true },
    indexes: "_id, scope, repository",
    sync: { isDelta: true, deepFields: ["value"] },
    feeds: ["repos.listRepositories", "repos.getBranches", "repos.getBranchDetails", "repos.getMeta", "repos.getTags", "repos.getReadme", "repos.getTree", "repos.getBlob", "repos.getBlame", "repos.getLastCommits", "repos.getCompare", "repos.getSearch", "repos.getLog", "repos.getPulls"],
  },
  repoBrowseAccess: {
    persistence: { kind: "collection", key: "repoBrowseAccess", perWindow: true },
    indexes: "_id, scope, repository",
    sync: { isDelta: true },
    feeds: ["repos.canBrowse"],
  },
  settingsData: {
    persistence: { kind: "collection", key: "settingsData" },
    sync: { isDelta: true, deepFields: ["value"] },
    feeds: ["users.getRecentProjectsWithGitInfo", "githubApp.listInstallations", "devices.listAgentBoxes", "mcpAuth.oauthStatus"],
  },
  sessions: {
    writtenBy: ["conversations"],
    persistence: {
      kind: "collection",
      key: "sessions",
      // Measured on a desktop app with ~60 working agents: 9 of every 10
      // session-row writes changed only these fields, each rewriting the
      // whole 3.4 KB row, and the browser process spent a core compacting
      // the IndexedDB they landed in.
      liveFields: [
        "updated_at", "message_count", "last_role_is_user", "context_tokens", "last_model_call_at",
        "activity", "daemon_alive_until", "producing_until", "last_heartbeat", "last_turn_origin",
      ],
    },
    localFirst: true,
    // Inbox triage gestures (dismiss/stash/pin) write the session row itself,
    // but the server-side row is the conversation. Without this mapping the
    // gesture only reached the server through the parallel write to
    // `conversations[id]` — a meta row that exists ONLY once the session has
    // been OPENED on this client. Triaging an unopened session was therefore a
    // silent local-only write; after the 5-min pending settle the dismiss
    // reconcile's CLEAR pass read the server's silence as "restored elsewhere"
    // and un-hid it ("I keep dismissing these and they keep coming back").
    // The whitelist keeps every other sessions field (server-derived
    // enrichment: agent_status, is_idle, author_name, …) undispatchable. It
    // carries exactly the real conversations fields that list-row gestures
    // write on the session row (dismiss/stash/pin/defer/rename/favorite);
    // enriched twins (is_pinned, is_deferred, display_title) stay local.
    dispatchTable: {
      table: "conversations",
      kind: "collection",
      // The manifest is the single source shared with the server's patch gate
      // (contracts/conversationFields), so the two allowlists cannot disagree.
      fields: [...DISPATCHABLE_CONVERSATION_FIELDS],
    },
  },
  conversations: {
    writtenBy: ["conversations", "peerTransfers"],
    persistence: { kind: "meta", key: "conversations" },
    localFirst: true,
    dispatchTable: { table: "conversations", kind: "collection" },
    // The daemon rewrites peer_transfer every few seconds, so a lock on it
    // would never see its echo and would freeze the strip.
    unprotectedFields: ["peer_transfer"],
  },
  tasks: {
    writtenBy: ["tasks"],
    persistence: { kind: "collection", key: "tasks" },
    hydration: { phase: "deferred" },
    localFirst: true,
    // The comment stream is append-only and reconciled wholesale by the
    // detail query: addTaskComment renders its optimistic row instantly, and
    // the server's full set (which includes the real comment) replaces it. A
    // field lock here could never retire — the temp-id stub never matches the
    // server echo — and would freeze the stream at its optimistic snapshot.
    // The stream lives in taskComments now; `comments` stays listed so a lock
    // an older build persisted on the row keeps expiring (cacheRetention).
    // `waits` likewise: addWait paints a stub the echo never equals (the
    // server stamps created_at, resolves a bare #42, may meet it at once),
    // and a lock would hide every later settle of the wait.
    unprotectedFields: ["comments", "waits"],
    // `cause` is rewritten by passes that leave updated_at alone (problem
    // scores and families, titles, names, merges), so a row whose scalars are
    // unchanged must still compare it by content or those writes are dropped.
    sync: { deepFields: ["cause"] },
    // Real tasks always carry a ct- short_id (required by schema, asserted by
    // webGetTaskDetail's lookup guard). Conversations masquerading as tasks
    // carry a session short id (jx…) or none. A non-array `comments` is a row
    // poisoned by a pre-fix pending lock (a lone comment object re-asserted as
    // the whole field — crashed the Threads page); dropping it at hydration
    // lets the live sync re-fill the row clean.
    validRow: (row: any) =>
      typeof row?.short_id === "string" && row.short_id.startsWith("ct-") &&
      (row.comments === undefined || Array.isArray(row.comments)),
    // `tasks` is the THIN list: a task's comments live in taskComments, held
    // only for the tasks a surface opened (lib/detailRows). Rows cached by a
    // build that kept the thread on the row shed it here.
    hydrateRow: thinTaskRow,
  },
  // A task's comment thread, keyed by the task's id: the half of the thin
  // split above that a task's page, an inline thread and the line's problem
  // list read. A row exists only for a task one of them opened; the store
  // keeps a held row current from every push that carries the thread
  // (inboxStore DETAIL_SPLITS), and `as_of` against the task row's
  // last_comment_at says when it has fallen behind. NOT localFirst:
  // addTaskComment paints its optimistic comment here and the server's full
  // set replaces it, so a lock could never retire. Bounded at hydration by
  // last-open recency (cacheRetention).
  taskComments: {
    persistence: { kind: "collection", key: "taskComments" },
    hydration: { phase: "deferred" },
    localFirst: false,
    validRow: (row: any) => Array.isArray(row?.comments),
    // The thread is the row: compared by content, or a new comment on a row
    // whose stamps did not move would be dropped.
    sync: { isDelta: true, deepFields: ["comments"] },
    feeds: ["taskMining.webGetTaskDetail"],
  },
  capabilityBindings: {
    writtenBy: ["capabilityBindings"],
    persistence: { kind: "collection", key: "capabilityBindings" },
    hydration: { phase: "deferred" },
    localFirst: true,
    validRow: (row: any) =>
      typeof row?.capability_slug === "string" && typeof row?.scope_kind === "string",
    // An optimistic stub keyed by client_key is superseded by the server row
    // carrying the same client_key — the tasks convention.
    sync: { altKey: "client_key" },
  },
  capabilityState: {
    persistence: { kind: "collection", key: "capabilityState" },
    hydration: { phase: "deferred" },
    // NOT localFirst, and that is the design: the mirror is server truth about
    // machines' disks — there is no optimistic write to protect, and pending
    // machinery would only delay the honest answer. See store/capabilities.ts's
    // header for the full argument.
    localFirst: false,
    validRow: (row: any) =>
      typeof row?.device_id === "string" && typeof row?.client === "string",
    // A COLLECTION keyed by server _id: rows are (device, client, scope)
    // tuples; a singleton would make every device's report clobber the fleet.
    sync: {},
  },
  // The kit (docs/architecture/team-kit.md): every item in the viewer's
  // workspaces, team and personal. Delta feed; a removed item arrives with
  // `removed_at` rather than vanishing. A web "Share" writes a stub carrying
  // the item's slug, superseded by the real row when it publishes.
  teamKitItems: {
    persistence: { kind: "collection", key: "teamKitItems" },
    hydration: { phase: "deferred" },
    localFirst: true,
    validRow: (row: any) => typeof row?.slug === "string" && typeof row?.workspace === "string",
    sync: { isDelta: true, altKey: "slug" },
    feeds: ["teamKit.webListTeamKitItems"],
  },
  // What codecast changed in each device's agent harness (CLAUDE.md, hooks,
  // ~/.claude/settings.json), for Settings > Harness. Server truth about a
  // machine's disk, so not localFirst. Delta: the feed is scoped to the device
  // on screen, and switching devices must not wipe the other one's cached
  // history. Rows never change once written.
  harnessChanges: {
    persistence: { kind: "collection", key: "harnessChanges" },
    hydration: { phase: "deferred" },
    localFirst: false,
    feeds: ["harnessChanges.listForDevice"],
    validRow: (row: any) => typeof row?.device_id === "string" && typeof row?.at === "number",
    sync: { isDelta: true },
  },
  docs: {
    writtenBy: ["docs"],
    persistence: { kind: "collection", key: "docs" },
    hydration: { phase: "deferred" },
    localFirst: true,
    // A board, sheet or dashboard opens at once from a placeholder row keyed by its client_key
    // (lib/createLiveArtifact); the server's row carries the same key and supersedes it.
    sync: { isDelta: true, altKey: "client_key" },
    // An archived doc arrives through the sync log with archived_at set; it
    // stays held (undo, its own page) but leaves every docs list.
    listed: (row: any) => !row?.archived_at,
    // `docs` is the THIN list: bodies live in docDetails (the doc page) and in
    // live webGet queries (embeds, pills). Drop a body a past channel cached —
    // unless it is an unsynced local edit still under a pending field lock.
    hydrateRow: (row: any, { pending }: { pending: Record<string, any> }) => {
      if (row?.content === undefined && row?.entries === undefined && row?.embedding === undefined) return row;
      if (pending[`docs:${row._id}:content`]) return row;
      const { content: _c, entries: _e, embedding: _m, ...rest } = row;
      return rest;
    },
  },
  // Doc bodies + detail joins, keyed by doc id — the local-first half of the
  // thin-list split above: `docs` rows shed their bodies, so this cache is
  // what lets a doc PAGE paint synchronously after a reload instead of
  // spinning on webGetDocDetail. Fed by the detail query on open and by the
  // recent-page body prefetch (useSyncDocs); bounded at hydration by
  // partitionDocDetailRetention (last-open LRU), so it holds what the user
  // reads, never the corpus. NOT localFirst: writes to real doc fields ride
  // the `docs` collection (updateDoc), which owns the pending locks — this is
  // a paint cache the live detail query reconciles.
  docDetails: {
    persistence: { kind: "collection", key: "docDetails" },
    hydration: { phase: "deferred" },
    localFirst: false,
    feeds: ["taskMining.webGetDocDetail"],
    // The detail query spreads the whole doc row, which includes the vector
    // embedding — dead weight for rendering; shed it on the way in like the
    // docs list does.
    hydrateRow: (row: any) => {
      if (row?.embedding === undefined) return row;
      const { embedding: _m, ...rest } = row;
      return rest;
    },
  },
  ...ORG_SYNC_COLLECTIONS,
  ...POOL_SYNC_COLLECTIONS,
  ...RECAP_SYNC_COLLECTIONS,
  ...SETTINGS_SYNC_SINGLETONS,
  // The decision queue (cast decide). Answering is local-first: the action
  // flips status on the draft and the resolution fields ride the generic
  // patch rail to the session_decisions table. Everything structural
  // (question, options, context) is server-owned and stays undispatchable.
  // The one home of every decision row: the viewer's queue (listForUser) and
  // the team's open line decisions the Line page reads (listOpenForLines),
  // and every decision of the workspace the Decisions page's Team view reads
  // (listForTeam), each feed pruning only its own rows (hooks/useSyncSessionDecisions);
  // `in_queue` marks the viewer's own, which the queue surfaces read.
  sessionDecisions: {
    writtenBy: ["sessionDecisions"],
    feeds: ["sessionDecisions.listForUser", "sessionDecisions.listOpenForLines", "decisionTeamList.listForTeam"],
    // The Team feed's stamp survives the queue feed's push of the same row, so the row stays in the Team view.
    // `reask_at` is this window's mark that it asked the decision's run again (store reaskDecision): the server never
    // sends it, so a push keeps it and it holds no lock waiting for an echo; a refused re-ask clears it.
    // `reexplain_req` and `reexplain_off` are the same kind of window-only marks, for Re-explain (store decisionReexplainSlice).
    // `reexplain` is the viewer's rewrite, joined from decision_reexplains: it changes with no scalar on the row, so it
    // is compared by content, or a landed rewrite never reaches the card.
    sync: { preserveFields: ["team_workspace", "reask_at", "reexplain_req", "reexplain_off"], deepFields: ["reexplain"] },
    persistence: { kind: "collection", key: "sessionDecisions" },
    hydration: { phase: "deferred" },
    localFirst: true,
    // `parked_on` is painted from the picked row before the server checks it; the echo's object replaces it whole.
    unprotectedFields: ["reask_at", "parked_on", "reexplain_req", "reexplain_off"],
    dispatchTable: {
      table: "session_decisions",
      kind: "collection",
      fields: ["status", "answer_index", "answer_text", "answer_json", "resolved_at"],
    },
  },
  // A session's goal (convex sessionGoals.ts, shared/contracts/sessionGoal):
  // the newest goal row of each open session, fed per conversation while it
  // is open, so delta. The pill above the composer reads it. localFirst: /goal
  // paints a stub keyed by client_key that the server row supersedes, and
  // pause, resume and clear flip the row before their named side effects land.
  sessionGoals: {
    persistence: { kind: "collection", key: "sessionGoals" },
    sync: { isDelta: true, altKey: "client_key" },
    localFirst: true,
    feeds: ["sessionGoals.forConversation"],
    writtenBy: ["sessionGoals"],
  },
  // A session's owners under the session_owners model (convex sessionOwnership
  // listOwners for an open conversation, listOwnersFor for the cards on
  // screen; store/sessionOwnersSlice): one row per conversation, keyed by its
  // id, fed while it is open or drawn, so delta. `people_ids` (who holds an
  // owner row), `role` and `parent_session` are what a change paints, held
  // until the read echoes them; `people_info` and the rest are detail.
  sessionOwners: {
    persistence: { kind: "collection", key: "sessionOwners" },
    sync: { isDelta: true, deepFields: ["people_ids", "people_info", "role", "parent_session", "implicit_starter"] },
    localFirst: true,
    feeds: ["sessionOwnership.listOwners", "sessionOwnership.listOwnersFor"],
  },

  // The composer's suggested reply (convex composerSuggestions.ts): one row
  // per conversation, its owner's only, fed while the conversation is open,
  // so delta. The ghost in the empty composer reads it (hooks/useComposerSuggestion).
  // Only the server writes it.
  composerSuggestions: {
    persistence: { kind: "collection", key: "composerSuggestions" },
    sync: { isDelta: true },
    feeds: ["composerSuggestions.forConversation"],
  },
  // Decision stacks (D5): the viewer's open stacks with their progress. The
  // list is the complete visible set, so a snapshot; every stack verb is a
  // named mutation and the row echoes back through this feed.
  // localFirst: reorder, remove and "group into a stack" flip the draft and
  // ride named dispatch side effects (reorderStack / removeFromStack /
  // createStackWith); the create stub is keyed by client_key so the server
  // row supersedes it through altKey.
  decisionStacks: {
    persistence: { kind: "collection", key: "decisionStacks" },
    hydration: { phase: "deferred" },
    localFirst: true,
    sync: { altKey: "client_key" },
    feeds: ["decisionStacks.listStacks"],
  },
  // The person's weekly cards (convex weeklyCards.ts), newest weeks first. A
  // snapshot: listMine is the complete set. localFirst: what a card shows and
  // its share link flip on the draft (setWeeklyCardOptions, setObjectShareLink
  // "card") and ride named dispatch side effects.
  weeklyCards: {
    persistence: { kind: "collection", key: "weeklyCards" },
    hydration: { phase: "deferred" },
    localFirst: true,
    feeds: ["weeklyCards.listMine"],
  },
  // Each person's priorities in every workspace the viewer holds (convex
  // priorities.list with no workspace, shared/contracts/priorities
  // PriorityRow). A snapshot: list returns the complete visible set across
  // them, one subscription for /priorities and the inbox. localFirst: each
  // field a priority control writes whole on a row (its place, status and
  // stamps, and the joined objects, which prioritiesSlice heldWhole writes
  // whole after an edit inside them) holds over pushes the server computed
  // before it had the write, so a drag no longer snaps back and a milestone
  // never disagrees with its count. The write's acknowledgement settles those
  // locks on whatever the server answers next (store/ackSettledLocks), so a
  // place the server computed differently, over rows this window does not
  // hold, lands instead of freezing. Every object the row joins is a deep field
  // (PRIORITY_OBJECT_FIELDS): a push that changes only one of them must
  // still land (store/__tests__/prioritiesSync.test.ts).
  priorities: {
    persistence: { kind: "collection", key: "priorities" },
    indexes: "_id, workspace",
    hydration: { phase: "deferred" },
    // altKey: a New priority paints as a row keyed by its client key, which the server row carries (priorities.create).
    sync: { deepFields: Object.keys(PRIORITY_OBJECT_FIELDS), altKey: "client_key" },
    localFirst: true,
    feeds: ["priorities.list"],
  },
  // The rank, id and title of each of the viewer's active priorities in
  // every workspace they hold (convex priorityRanks.mine): what every inbox
  // card's priority chip names, in any view (store/priorityOrder); while the
  // Priorities view is up the active workspace's ranks read off `priorities`.
  // A snapshot: mine returns the complete set.
  priorityRanks: {
    persistence: { kind: "collection", key: "priorityRanks" },
    hydration: { phase: "deferred" },
    feeds: ["priorityRanks.mine"],
  },
  // What only convex priorities.show returns for a priority a page or a
  // reference opened, keyed by the priority's _id (lib/priorityDetail): the
  // owner's corrections, sessions whose milestone is gone, links and plan
  // where the list row has none, and the row itself only for a priority the
  // list does not hold. Readers lay it over the `priorities` row, which wins
  // for every field it carries. Delta: each surface feeds its own; capped
  // like the detail collections (lib/detailRows). Every array it holds is a deep field, so a push that only lengthens History lands.
  priorityDetails: {
    persistence: { kind: "collection", key: "priorityDetails" },
    hydration: { phase: "deferred" },
    sync: { isDelta: true, deepFields: ["corrections", "shipped_sessions", "calls", "progress_history", "other_sessions", "links", "plan", "base"] },
    feeds: ["priorities.show"],
    // A detail's items are their priority's home only while a feeder holds its answer live (hooks/usePriorityDetail), and none is at boot.
    hydrateRow: ({ items: _items, ...row }: any) => row,
  },
  // "Handled without you": decisions a role answered under a grant in the
  // last 14 days, with the role and grant for disagree / reopen. Snapshot.
  handledDecisions: {
    persistence: { kind: "collection", key: "handledDecisions" },
    hydration: { phase: "deferred" },
    localFirst: true,
    feeds: ["sessionDecisions.listHandledByRoles"],
  },
  // The decision document page's context (doc body, task, stack, ladder,
  // people, grant offer), one row per decision viewed or open. Delta: each
  // feed sends its own rows and must not evict the others. Every field but _id is an
  // object, and a row whose scalars match keeps its old identity, so each is
  // compared by content: otherwise a pass, an escalation or an answer that
  // lands while the page is cached never reaches it.
  decisionDetails: {
    persistence: { kind: "collection", key: "decisionDetails" },
    hydration: { phase: "deferred" },
    // `reask_at`, `reexplain_req` and `reexplain_off`: the same window-only marks as on sessionDecisions, for a decision the viewer holds no queue row of.
    sync: { isDelta: true, deepFields: ["decision", "doc", "task", "stack", "ladder", "asked_users", "holder_role", "grant_offer", "grant", "superseded"], preserveFields: ["reask_at", "reexplain_req", "reexplain_off"] },
    // getWithDocMany: the sync host keeps every open decision's context cached (useSyncOpenDecisionDetails).
    feeds: ["sessionDecisions.getWithDoc", "sessionDecisions.getWithDocMany"],
  },
  // Whom a card from another workspace can be passed to (decisionHandoff.handoffParty):
  // its team's people and whom Escalate reaches, keyed by decision id. Fed only
  // while such a card's pass control is on screen (useHandoffParty). Never
  // persisted: it is asked again when the card is.
  decisionHandoffParties: {
    sync: { isDelta: true, deepFields: ["people", "escalate_to"] },
    feeds: ["decisionHandoff.handoffParty"],
  },
  // Whom a priority can be passed to (priorities.takers), per short id: its team's people, not
  // necessarily the open workspace's roster. Fed while its Pass to… is open (hooks/usePriorityTakers).
  priorityTakers: { sync: { isDelta: true, deepFields: ["people"] }, feeds: ["priorities.takers"] },
  // A decision's team thread (decisionThread.thread, store/decisionThreadTypes.ts).
  // decisionThreads: who the thread talks to, one row per decision viewed.
  // decisionComments: every entry, keyed by its review_comments id. Delta:
  // each surface feeds its own decision and must not evict the others. A
  // comment paints from its stub, keyed by the client id it was sent with,
  // until the server row carrying that client id supersedes it.
  decisionThreads: {
    persistence: { kind: "collection", key: "decisionThreads" },
    hydration: { phase: "deferred" },
    // Only the owner moves on a row, so it compares by content.
    sync: { isDelta: true, deepFields: ["owner"] },
    feeds: ["decisionThread.thread"],
  },
  decisionComments: {
    persistence: { kind: "collection", key: "decisionComments" },
    hydration: { phase: "deferred" },
    sync: { isDelta: true, altKey: "client_id", deepFields: ["event_to_names"] },
    // Edit, delete and resolve paint here first and are held until the echo.
    localFirst: true,
    indexes: "_id, decision_id, created_at",
    feeds: ["decisionThread.thread"],
  },
  // Side answers (`/btw` in a conversation's composer, convex/sideAnswers.ts):
  // the viewer's own questions about a conversation and the cheap model's
  // answers, shown in the Ask panel and never in the transcript. Delta: each
  // open conversation feeds its own rows and must not evict the others'. A
  // question paints from its stub, keyed by the client id it was sent with,
  // until the server row carrying that client id supersedes it.
  sideAnswers: {
    persistence: { kind: "collection", key: "sideAnswers" },
    hydration: { phase: "deferred" },
    sync: { isDelta: true, altKey: "client_id" },
    indexes: "_id, conversation_id",
    feeds: ["sideAnswers.listForConversation"],
  },
  // Task evidence (the-line.md L6): the one object taskEvidence.get computes
  // for a task (pages by station, docs, images, files, PR, verdict), one row
  // per task viewed, keyed by the task's Convex id. Delta: each task page
  // feeds its own row and must not evict the others.
  // One Ship control (docs/architecture/ship.md): per thing Ship can be
  // pressed on, the plan a press runs now and the latest run. Keyed by the
  // target ("task:<id>", "conversation:<id>", "pull_request:<id>").
  shipTargets: {
    persistence: { kind: "collection", key: "shipTargets" },
    hydration: { phase: "deferred" },
    sync: { isDelta: true },
    feeds: ["ship.forTarget"],
  },
  taskEvidence: {
    persistence: { kind: "collection", key: "taskEvidence" },
    hydration: { phase: "deferred" },
    sync: { isDelta: true },
    feeds: ["taskEvidence.get"],
  },
  // The newest model-written change guide per pull request (prGuides.forPr),
  // keyed by the pull request's Convex id. Delta: each PR page feeds its own
  // row and must not evict the others.
  prGuides: {
    persistence: { kind: "collection", key: "prGuides" },
    hydration: { phase: "deferred" },
    sync: { isDelta: true },
    feeds: ["prGuides.forPr"],
  },
  // A project's expectations (the-line-model.md LM5; line-map.md LX3): the
  // forProject view (the current document, its history, the open proposals
  // with their changes, whether the viewer is the project's person), one row
  // per project viewed, keyed by the project's Convex id. Delta: each panel
  // feeds its own row and must not evict the others. Everything that changes
  // on the row is nested (the document, its history, the proposals, the
  // usage), so those compare by content: by scalars alone an echo that keeps
  // current_version (a paint already reached it) was dropped whole.
  projectExpectations: {
    persistence: { kind: "collection", key: "projectExpectations" },
    hydration: { phase: "deferred" },
    sync: { isDelta: true, deepFields: ["doc", "versions", "proposals", "usage", "sources", "routine", "project"] },
    feeds: ["expectations.forProject"],
  },
  // A project's outputs (ct-94262), two rows per project viewed: the members
  // part (projectOutputs.members: sessions, tasks, images) keyed by the
  // project's Convex id, and the items part (projectOutputs.items: pull
  // requests, pages, docs) keyed `<id>:items`. Delta: each project page feeds
  // its own rows. Everything on a row is a nested list, compared by content.
  projectOutputs: {
    persistence: { kind: "collection", key: "projectOutputs" },
    hydration: { phase: "deferred" },
    sync: { isDelta: true, deepFields: ["project", "sessions", "tasks", "plan_ids", "prs", "pages", "docs", "images"] },
    feeds: ["projectOutputs.members", "projectOutputs.items"],
  },
  // Every project's expectations in a workspace, one summary row each
  // (expectations.overview): the /expectations page. Snapshot: the query is
  // the workspace's complete set. Rows carry the workspace key.
  expectationsOverview: {
    persistence: { kind: "collection", key: "expectationsOverview" },
    hydration: { phase: "deferred" },
    sync: { deepFields: ["project", "most_broken"] },
    feeds: ["expectations.overview"],
  },
  // A trial project's cards (convex lineTrial.cards): each gate a trial line
  // run reached, asked of nobody, with its change card. The /trial page.
  // Snapshot of the workspace's cards; rows carry the workspace key. An
  // answer paints the row at once (trialAnswer) and rides dispatch.
  trialCards: {
    persistence: { kind: "collection", key: "trialCards" },
    hydration: { phase: "deferred" },
    localFirst: true,
    // `reask_at` is this window's mark that it asked the card's run again (trialReask): kept across pushes, never locked.
    unprotectedFields: ["reask_at"],
    indexes: "_id, project_id",
    // evidence, cited, rule, coverage and overlaps are joined live (lineTrial.cardView) and change while the card row does not.
    sync: { deepFields: ["options", "card", "proposal", "answer", "evidence", "cited", "rule", "evals_owed", "coverage", "overlaps", "rebuilding", "judge_fix", "superseded"], preserveFields: ["reask_at"] },
    feeds: ["lineTrial.cards"],
  },
  // The workspace's trial projects (convex lineTrial.projects), and what each
  // trial has cost (lineTrial.spend, one row per project, so delta).
  trialProjects: {
    persistence: { kind: "collection", key: "trialProjects" },
    hydration: { phase: "deferred" },
    sync: { deepFields: ["dispatch"] },
    feeds: ["lineTrial.projects"],
  },
  // Each trial problem's latest run (lineTrial.runs), keyed by the problem:
  // a failed run is a row of its own on /trial, and its rerun (trialRerun)
  // flips the same row back to pending at once.
  trialRuns: {
    persistence: { kind: "collection", key: "trialRuns" },
    hydration: { phase: "deferred" },
    localFirst: true,
    indexes: "_id, project_id",
    // stopped (lineTrial.stopOf) is derived from the run's stations and the problem's comments and findings, which change while the run row does not.
    sync: { deepFields: ["stopped", "superseded"] },
    feeds: ["lineTrial.runs"],
  },
  trialSpend: {
    persistence: { kind: "collection", key: "trialSpend" },
    hydration: { phase: "deferred" },
    sync: { isDelta: true, deepFields: ["budget", "outside"] },
    feeds: ["lineTrial.spend"],
  },
  // A project's leading stages (convex lineStages.flow): its moment kinds with
  // their extractors, its judges with their prompts and runs, withdrawn
  // findings and the grouping rule. One row per project, so delta. The Map's
  // flow band and each stage's drawer read it.
  lineStages: {
    persistence: { kind: "collection", key: "lineStages" },
    hydration: { phase: "deferred" },
    sync: { isDelta: true, deepFields: ["sources", "window", "kinds", "judges", "retired", "grouping"] },
    feeds: ["lineStages.flow"],
  },
  // A trial's dispatcher as a dry pass sees it (lineStages.dispatch): its queue
  // in order, its room and what holds it. Fed only while its drawer is open.
  lineDispatch: {
    persistence: { kind: "collection", key: "lineDispatch" },
    hydration: { phase: "deferred" },
    sync: { isDelta: true, deepFields: ["pass", "room", "last"] },
    feeds: ["lineStages.dispatch"],
  },
  // An agent judge's reviews (lineStages.reviews): the queue by status, what
  // runs where, the newest finished. Fed only while the judge's page is open.
  lineReviews: {
    persistence: { kind: "collection", key: "lineReviews" },
    hydration: { phase: "deferred" },
    sync: { isDelta: true, deepFields: ["counts", "running", "recent", "failed", "averages"] },
    feeds: ["lineStages.reviews"],
  },
  // Saved views: the sidebar rail and its pinned rows. A pin lives in client
  // UI state and renders offline, but its click resolves the view row from
  // this collection — unpersisted, that lookup found nothing after an offline
  // boot and the click silently did nothing. Snapshot, not delta: webList is
  // the complete visible set (SYNC_REGISTRY keeps it out of delta mode).
  savedViews: {
    persistence: { kind: "collection", key: "savedViews" },
    feeds: ["savedViews.webList"],
  },
  // Codecast mods (lib/mods, plan pl-839): every mod the viewer can see, with
  // the bundle each one runs. Persisted so an enabled mod starts at boot from
  // the cache, offline included. Snapshot: webList is the complete visible set.
  mods: {
    persistence: { kind: "collection", key: "mods" },
    localFirst: true,
    feeds: ["mods.webList"],
  },
  // What mods' local halves published ($.publish), read by their sandboxed
  // halves ($.local.get). Server-written only; a snapshot of the viewer's set.
  modState: {
    persistence: { kind: "collection", key: "modState" },
    feeds: ["modLocal.webState"],
  },
  // Objects of the kinds mods declare (bug-14, inc-3): one collection for
  // every kind, rows carrying a workspace access key like tasks.
  modObjects: {
    persistence: { kind: "collection", key: "modObjects" },
    hydration: { phase: "deferred" },
    localFirst: true,
    feeds: ["modObjects.webList"],
  },
  plans: {
    persistence: { kind: "collection", key: "plans" },
    hydration: { phase: "deferred" },
    localFirst: true,
    sync: { isDelta: true },
    feeds: ["plans.webList"],
  },
  // A plan's page joins (its tasks snapshot, sessions, charter doc body,
  // comments and author), keyed by the plan's _id; the plan's own fields stay
  // on its `plans` row. Fed by the plan page (usePlanDetail) and read ahead
  // for the workspace's active plans by the sync host (useSyncPlanDetailsAhead).
  planDetails: {
    persistence: { kind: "collection", key: "planDetails" },
    hydration: { phase: "deferred" },
    sync: { isDelta: true, deepFields: ["tasks", "sessions", "comments", "author"] },
  },
  projects: {
    writtenBy: ["projects"],
    persistence: { kind: "collection", key: "projects" },
    hydration: { phase: "deferred" },
    localFirst: true,
    // Liberal delta cache like the others; a snapshot here was the one
    // remaining collection that pruned by absence. The line profile
    // (signals.publishProfile) is replaced whole without touching any scalar,
    // so it is content-compared or a refetch lands as a no-op. A create paints
    // a stub keyed by its `client_key`; the server row carrying the same key
    // supersedes it.
    sync: { isDelta: true, altKey: "client_key", deepFields: ["line_profile"] },
  },
  // Initiatives (initiatives-projects-role-page.md I1). SNAPSHOT, not delta:
  // initiatives.webList returns the complete visible set of the workspace, so
  // a row absent from a push is gone. A workspace holds tens of them, which is
  // why they ride one live query and not the sync log. The row is raw
  // (shared/contracts/initiative): progress, leads and sub initiatives are
  // derived at render. A create paints a stub keyed by `client_key`; the
  // server row that carries the same key supersedes it.
  initiatives: {
    persistence: { kind: "collection", key: "initiatives" },
    indexes: "_id, short_id",
    hydration: { phase: "deferred" },
    localFirst: true,
    sync: { altKey: "client_key" },
    // The server's copy of the latest update and its stamp: its clock and its
    // id. A client cannot predict either, so a lock on them would never
    // retire. `health` itself is predictable and stays protected.
    // The intent record's four lists (I5) are edited one entry at a time, by
    // key, by several writers: a role's session, an accepted proposal and a
    // teammate all add to the list this device holds. A lock holds the whole
    // list and retires only when the echo equals it, so one entry this
    // device had not seen would hide every later push of that list for good.
    // So the lists hold no lock: the entry paints from the shared reducer
    // (the same one the server runs) and the server's list lands whole on
    // the next push. A push computed before the write reverts the entry until
    // the echo, moments later.
    // The reported numbers (`scoreboard`, `score_history`) are the server's
    // to write; the web only paints where a metric edit carries them.
    unprotectedFields: ["health_at", "latest_update_id", "updated_at", "milestones", "questions", "decisions", "sources", "scoreboard", "score_history"],
    feeds: ["initiatives.webList"],
  },
  // Each environment a goal names, with its latest attempt and link (convex
  // envs.workspaceStandings), one row per env keyed workspace|env. The level
  // and note live on the goal row (initiatives.envs); the goal page joins them.
  envStandings: {
    persistence: { kind: "collection", key: "envStandings" },
    hydration: { phase: "deferred" },
    // The attempt and the link are objects: a new run must replace them.
    sync: { deepFields: ["attempt", "link"] },
    feeds: ["envs.workspaceStandings"],
  },
  // One initiative's updates, newest first, fed for the initiative on screen.
  // Delta: each page feeds its own initiative's rows and must not evict the
  // others. NOT localFirst, for chat's reason: an update is append only and
  // its `at` is a server clock, so a field lock could never retire. The stub
  // renders until the row with the same `client_key` supersedes it.
  initiativeUpdates: {
    persistence: { kind: "collection", key: "initiativeUpdates" },
    indexes: "_id, initiative_id",
    hydration: { phase: "deferred" },
    sync: { isDelta: true, altKey: "client_key" },
    feeds: ["initiatives.webUpdates"],
  },
  buckets: {
    writtenBy: ["buckets"],
    persistence: { kind: "collection", key: "buckets" },
    localFirst: true,
    // Field edits (rename / archive / color / sort) dispatch as generic patches.
    dispatchTable: { table: "inbox_buckets", kind: "collection" },
  },
  // Server writes flow through the assignSessionToBucket side effect (upsert by
  // user+conversation), not patches — so no dispatchTable here. localFirst keeps
  // optimistic assignments protected until the server row syncs back.
  bucketAssignments: {
    writtenBy: ["buckets"],
    persistence: { kind: "collection", key: "bucketAssignments" },
    localFirst: true,
  },
  // Teammate comments. Every write flows through a named, receipt-backed
  // dispatch side effect. In particular edits must not also ride generic
  // patches: that path can silently no-op after deletion/access revocation.
  comments: {
    writtenBy: ["comments"],
    persistence: { kind: "collection", key: "comments" },
    hydration: { phase: "deferred" },
    localFirst: true,
  },
  ...CHAT_SYNC_COLLECTIONS,
  // Per-session read marks (sessionReads.listMine): where the viewer's
  // attention stopped in each conversation. Unread is DERIVED from the mark
  // against the session's own updated_at (shared isSessionUnread), never
  // stored, so an ack and a new turn cannot disagree. A delta overlay because
  // the query carries a bounded window of the newest marks; altKey lets the
  // server row supersede the `sessionread-<id>` stub the optimistic ack wrote.
  sessionReads: {
    persistence: { kind: "collection", key: "sessionReads" },
    localFirst: true,
    sync: { isDelta: true, altKey: "conversation_id" },
    indexes: "_id, conversation_id",
    feeds: ["sessionReads.listMine"],
  },
  // How loudly the viewer hears each session they set one for
  // (sessionWatch.listMine): every message, needs input, or muted. Keyed
  // `sn:<conversation id>` on the server row and the optimistic one alike, so
  // a set paints at once and the echo lands on the same row. A snapshot: the
  // query returns every setting, so a cleared one drops out.
  sessionNotify: {
    persistence: { kind: "collection", key: "sessionNotify" },
    localFirst: true,
    feeds: ["sessionWatch.listMine"],
  },
  // The server's own per-channel unread numbers (chat.listChannels' rail). A
  // small array, so a meta blob: it is the only honest count for a channel whose
  // messages this client has never loaded, and having it at boot means the rail
  // paints its badges before any query answers.
  chatRail: {
    persistence: { kind: "meta", key: "chatRail" },
    hydration: { phase: "deferred" },
  },
  // The Threads inbox (threads.listMine): one derived row per thread the
  // viewer is in, every kind (chat, comment, task), keyed `${kind}:${root_key}`.
  // Persisted so the page opens on its cached threads; a delta overlay so a
  // page of entries never prunes the rest.
  threadInbox: {
    persistence: { kind: "collection", key: "threadInbox" },
    hydration: { phase: "deferred" },
    sync: { isDelta: true },
    indexes: "_id, kind, team_id, channel_id, conversation_id, task_id",
    // decisionThread.myThreads: the viewer's decision threads, so a decision's row shows its unread.
    feeds: ["threads.listMine", "threads.listMineRows", "decisionThread.myThreads"],
  },
  // A published page's Threads slice (threads.listMine payload.pages): title,
  // slug and the newest comments of each page discussion, keyed by artifact
  // id (the page kind's root_key). A delta overlay so one page of entries
  // never prunes the rest. Not localFirst: the optimistic reply is a stub row
  // appended in the action and superseded by client_id when the server's
  // entity syncs back (see addPageComment).
  pageThreads: {
    persistence: { kind: "collection", key: "pageThreads" },
    hydration: { phase: "deferred" },
    sync: { isDelta: true },
    feeds: ["threads.listMine"],
  },

  // ── Tier-2 collections: surfaces that used to render from a live query ──
  // Each is ONE entry. The Dexie table, the sync defaults, the {} at boot, the
  // typed store slot and the feed-leakage guard all derive from it.

  // Triggers (agent_tasks). webList returns the COMPLETE set for the user, so
  // this is a snapshot sync (absence = deleted), not a delta. localFirst: the
  // pause/resume/run-now/cancel gestures flip status on the draft and ride
  // named dispatch side effects to the real mutations.
  agentTasks: {
    persistence: { kind: "collection", key: "agentTasks" },
    hydration: { phase: "deferred" },
    localFirst: true,
    // A project's new source paints a stub keyed by its client_key; the server row carrying it supersedes it.
    sync: { altKey: "client_key" },
    feeds: ["agentTasks.webList"],
  },
  // The roster's blind spot, filled: triggers armed under ANOTHER account (a
  // remote daemon's bot login) that drive a conversation the viewer can see.
  // webList is indexed by user_id, so it can never carry them; the client names
  // the candidate conversations off its own armed_trigger_kind stamps and asks
  // webListForConversations for exactly those (components/triggerTasks.ts,
  // foreignTriggerConvIds). A separate key because the query returns the
  // COMPLETE set for the ids it was asked about — snapshot, like webList — and
  // two snapshot feeders would delete each other's rows out of one collection.
  // localFirst like agentTasks: the management verbs work on a foreign trigger
  // too (only delete is owner-only, getManageableTask), so pause/resume/run-now
  // flip this draft and need the same field protection until the echo lands.
  foreignTriggers: {
    persistence: { kind: "collection", key: "foreignTriggers" },
    hydration: { phase: "deferred" },
    localFirst: true,
    sync: {},
    feeds: ["agentTasks.webListForConversations"],
  },
  // A project's sources armed by teammates (projectSources.teammateSources):
  // the Sources panel lists them beside the viewer's own, which stay in
  // agentTasks. Delta: each project page feeds its project's rows, and drops
  // the ones of that project the answer no longer holds.
  projectTeammateSources: {
    persistence: { kind: "collection", key: "projectTeammateSources" },
    hydration: { phase: "deferred" },
    sync: { isDelta: true, deepFields: ["event_filter"] },
    feeds: ["projectSources.teammateSources"],
  },
  // Issue sync sources (issue_sync_sources, docs/architecture/issue-sync.md
  // S1.3): the Linear teams/projects and GitHub repos a workspace imports,
  // one row per codecast project. listSources returns the COMPLETE visible
  // set, so snapshot — absence means the source was removed.
  //
  // localFirst: pause/resume, the delegation settings and remove all flip the
  // draft and ride named dispatch side effects (addIssueSyncSource /
  // updateIssueSyncSource / removeIssueSyncSource) to the real mutations.
  // `addSource` takes no client key, so an add's optimistic stub has no altKey
  // to supersede onto; the next snapshot carries the real row and drops the
  // stub, which is the same convergence by a slower door.
  // Agent definitions and chains (settings > Agent library, `cast agent`).
  // A workspace's complete set rides one snapshot query each; the upsert
  // stamps a client_key so an optimistic stub supersedes onto its row.
  agentDefinitions: {
    persistence: { kind: "collection", key: "agentDefinitions" },
    hydration: { phase: "deferred" },
    localFirst: true,
    indexes: "_id, name",
    sync: { altKey: "client_key" },
    feeds: ["agentDefinitions.list"],
  },
  // Vault (docs/architecture/vault.md): secrets' metadata only. Values never
  // reach the store, IndexedDB or the outbox: create, rotate, fulfill and
  // reveal call their Convex actions directly. A create paints a stub that
  // takes its short_id from the action's answer, and the snapshot carrying
  // that short_id supersedes it. A few small rows, hydrated before first paint
  // so a returning Vault never paints empty while its cache loads.
  secrets: {
    persistence: { kind: "collection", key: "secrets" },
    localFirst: true,
    indexes: "_id, name",
    sync: { altKey: "short_id" },
    feeds: ["secrets.list"],
  },
  // A team's Vault groups (vaultAccess.listGroups): each with its people and
  // the secrets it reaches, filed by the team's workspace key. Snapshot per
  // team; edits paint here first (createVaultGroup and its siblings).
  vaultGroups: {
    persistence: { kind: "collection", key: "vaultGroups" },
    hydration: { phase: "deferred" },
    localFirst: true,
    // Delta: each answer is one team's; its feeder drops that team's groups the answer lacks (useSyncVaultGroups).
    sync: { isDelta: true, deepFields: ["people", "secrets"] },
    feeds: ["vaultAccess.listGroups"],
  },
  // A secret's history in its detail panel: per secret opened, one row for its
  // activity (`events:<id>`) and one for its previous values (`versions:<id>`),
  // each holding the query's answer in `rows`. Metadata only, as in the list;
  // no value is ever in either answer. Delta: each panel feeds its own rows and
  // must not evict another secret's.
  secretHistory: {
    persistence: { kind: "collection", key: "secretHistory" },
    hydration: { phase: "deferred" },
    sync: { isDelta: true, deepFields: ["rows"] },
    feeds: ["secrets.events", "secrets.versions"],
  },
  agentChains: {
    persistence: { kind: "collection", key: "agentChains" },
    hydration: { phase: "deferred" },
    localFirst: true,
    indexes: "_id, name",
    sync: { altKey: "client_key" },
    feeds: ["agentDefinitions.listChains"],
  },
  issueSyncSources: {
    persistence: { kind: "collection", key: "issueSyncSources" },
    hydration: { phase: "deferred" },
    localFirst: true,
    indexes: "_id, project_id",
    sync: {},
    feeds: ["issueSync.listSources"],
  },
  // A trigger's run history: one window per task (webListRuns is capped at
  // 100 rows), so a delta overlay keeps every opened trigger's runs. Rows are
  // keyed by run_key (the server's `_id` is the conversation and repeats for
  // inject-mode runs) — the feeder stamps _id = run_key and task_id.
  agentTaskRuns: {
    persistence: { kind: "collection", key: "agentTaskRuns" },
    hydration: { phase: "deferred" },
    indexes: "_id, task_id",
    sync: { isDelta: true },
    feeds: ["agentTasks.webListRuns"],
  },
  // Workflow definitions. webList is a 50-newest window, so delta; webGet
  // and webGetBySlug overlay one row each (a project's customized line is
  // fed by slug, so it arrives whatever its age). webPool overlays the flows
  // published to a workspace's pool, teammates' included (flows.md FL2), so
  // rows carry an access key and list through the workspace chokepoint. The
  // fork is written here (saveLineWorkflow): it paints a stub that the server
  // row supersedes by slug, unique per user.
  workflows: {
    persistence: { kind: "collection", key: "workflows" },
    hydration: { phase: "deferred" },
    localFirst: true,
    sync: { isDelta: true, altKey: "slug" },
    // The server's clock; a client cannot predict it.
    unprotectedFields: ["created_at", "updated_at"],
    feeds: ["workflows.webList", "workflows.webGet", "workflows.webGetBySlug", "workflows.webPool", "workflow_runs.graphOfRun"],
  },
  // The graph a run executes when it pinned a version of its workflows row
  // (convex lib/runGraph.ts, ct-98653), keyed by the version: runs of one
  // slug started on different versions each draw their own, and the row in
  // `workflows` stays the slug as last pushed. Delta: each run feeds its own.
  runGraphs: {
    persistence: { kind: "collection", key: "runGraphs" },
    hydration: { phase: "deferred" },
    sync: { isDelta: true },
    feeds: ["workflow_runs.pinnedGraphOfRun"],
  },
  // Workflow runs, fed by four windows (listDynamicRuns, listForWorkflow,
  // get, listRuns) that overlay into one collection, last push wins. Every
  // feed attaches each node's `session` under a shared read budget, so a
  // list push over the detail row keeps the session rows; a run past the
  // budget carries none and its rows fall back to the daemon handle.
  // localFirst: answering a gate flips the run to running in the draft
  // (store respondToGate) and holds until the settle echoes it.
  workflowRuns: {
    persistence: { kind: "collection", key: "workflowRuns" },
    hydration: { phase: "deferred" },
    localFirst: true,
    indexes: "_id, workflow_id",
    // A node's session is a join that moves no scalar on the row, and the lease rewrites
    // lease_place without updated_at (repoLeases.setRunPlace): both compare by content.
    sync: { isDelta: true, deepFields: ["node_statuses", "superseded", "lease_place"] },
    feeds: ["workflow_runs.listDynamicRuns", "workflow_runs.listForWorkflow", "workflow_runs.get", "workflow_runs.byIds", "workflow_runs.listRuns", "sessionFlowRuns.forConversation", "sessionFlowRuns.forTeam", "sessionFlowRuns.ofSession", "sessionFlowRuns.forPullRequest"],
  },
  // Signals (the-line-end-to-end.md LE3, LE13): the active workspace's last
  // two weeks, bodies left out, and every finding of a problem opened in the
  // line (forTask) whatever its age. Two feeds into one home, so delta, the
  // window's leavers dropped without a tombstone (useSyncSignals). Rows
  // carry the workspace key and enumerate through useWorkspaceCollection.
  signals: {
    persistence: { kind: "collection", key: "signals" },
    hydration: { phase: "deferred" },
    sync: { isDelta: true },
    feeds: ["signals.webList", "signals.forTask"],
  },
  // The line workspace (line-workspace.md LW2, LW4). Labels: a person's
  // verdict on one decision a step made, one per person per decision. The
  // workspace's labels are one complete answer, so a snapshot; a label is
  // painted at once by labelDecision as a stub keyed by its natural key
  // (run:node:user), which the server row supersedes.
  lineLabels: {
    persistence: { kind: "collection", key: "lineLabels" },
    hydration: { phase: "deferred" },
    localFirst: true,
    indexes: "_id, run_id",
    sync: { altKey: "key" },
    unprotectedFields: ["at"],
    feeds: ["lineWorkspace.labels"],
  },
  // What a station was handed (its session's first message), read when a
  // decision is opened, one row per station session. Delta: each opened
  // station overlays its own row.
  stationInputs: {
    persistence: { kind: "collection", key: "stationInputs" },
    hydration: { phase: "deferred" },
    sync: { isDelta: true },
    feeds: ["lineWorkspace.stationInput"],
  },
  // A project's causes' occurrences over the history window, one row per
  // cause (the Timeline's series; `signals` keeps two weeks with their
  // words), and the deploys codecast knows of for the project. Both are fed
  // per project, so delta: one project's feed never prunes another's rows.
  lineOccurrences: {
    persistence: { kind: "collection", key: "lineOccurrences" },
    hydration: { phase: "deferred" },
    indexes: "_id, project_id",
    sync: { isDelta: true, deepFields: ["observed", "reopened", "sources"] },
    feeds: ["lineWorkspace.occurrences"],
  },
  // Every settled line card on a project's causes, answered by anyone (the
  // card's words and answer, never its body): what each attempt proposed. An
  // open card lives in sessionDecisions, fed the team's open line decisions.
  // Per project, so delta.
  lineCards: {
    persistence: { kind: "collection", key: "lineCards" },
    hydration: { phase: "deferred" },
    indexes: "_id, project_id",
    sync: { isDelta: true, deepFields: ["card", "options"] },
    feeds: ["lineWorkspace.cards"],
  },
  // Deploy objects (deploys.md): one row per project a deploy belongs to.
  // Deploy on the Deploys view paints a stub keyed by client_key, which the
  // server row supersedes.
  lineDeploys: {
    persistence: { kind: "collection", key: "lineDeploys" },
    hydration: { phase: "deferred" },
    indexes: "_id, project_id",
    sync: { isDelta: true, altKey: "client_key", deepFields: ["carries", "after", "commits"] },
    feeds: ["lineWorkspace.deploys"],
  },
  // A team's deploy targets (deploys.md DP10 to DP12): one row per repository
  // and target, its config and the commits on main waiting to go out there,
  // grouped by the session that wrote them. Its deploys live in teamDeploys.
  deployTargets: {
    persistence: { kind: "collection", key: "deployTargets" },
    hydration: { phase: "deferred" },
    indexes: "_id, workspace",
    sync: { isDelta: true, deepFields: ["queue", "paths", "live_reader", "last_read", "rollback_inputs"] },
    feeds: ["deployTargets.view"],
  },
  // Each repository's production (deploys.md DP17), one row per repository
  // keyed by it, fed beside its targets: its standing pause and whether the
  // viewer may pause, lift and roll back. Every target of the repository reads
  // its pause from here. localFirst: Pause, Lift and Roll back paint the row
  // (lineSlice) and `can_lift` holds until its echo, so a refused write puts it
  // back. `pause` is unprotected: the server stamps when, what lifts it and the
  // rollback's dp-N and task, so its echo replaces the painted pause rather
  // than matching it.
  deployProductions: {
    persistence: { kind: "collection", key: "deployProductions" },
    hydration: { phase: "deferred" },
    localFirst: true,
    indexes: "_id, workspace",
    sync: { isDelta: true, deepFields: ["pause"] },
    unprotectedFields: ["pause"],
    feeds: ["deployTargets.view"],
  },
  // Every deploy of a team's targets the Deploys page shows: live, going out,
  // history, each once, with the sessions whose commits it carried. A press of
  // Deploy, Redeploy or Roll back paints a stub keyed by client_key, which the
  // server row supersedes.
  teamDeploys: {
    persistence: { kind: "collection", key: "teamDeploys" },
    hydration: { phase: "deferred" },
    indexes: "_id, workspace",
    sync: { isDelta: true, altKey: "client_key", deepFields: ["sessions", "steps", "tasks", "commit_rows", "after"] },
    feeds: ["deployTargets.view", "deployRefs.recentForTeam"],
  },
  // Each repository's pipeline (pipeline.md PL6, contracts/pipeline.ts): its
  // change and release flows as its checkout resolves them, one row per
  // repository keyed by it, published beside its deploy targets. Delta, as
  // deployTargets: one team's feed must not drop another team's rows.
  pipelines: {
    persistence: { kind: "collection", key: "pipelines" },
    hydration: { phase: "deferred" },
    indexes: "_id, workspace",
    sync: { isDelta: true, deepFields: ["change", "release"] },
    feeds: ["pipelines.forTeam"],
  },
  // Each repository's drawn face in a workspace (convex/repoIcons.ts), one
  // row per workspace and repository, its icon absent until drawn. Delta: one
  // workspace's feed must not drop another workspace's rows.
  repoIcons: {
    persistence: { kind: "collection", key: "repoIcons" },
    hydration: { phase: "deferred" },
    indexes: "_id, workspace",
    sync: { isDelta: true, deepFields: ["icon"] },
    feeds: ["repoIcons.forWorkspace"],
  },
  // Every device's checkouts of a team's repositories (ct-98780,
  // contracts/checkouts.ts): ahead/behind, uncommitted work by session, the
  // level sweep's state. One row per device and path; the feed returns a
  // team's whole set.
  checkouts: {
    persistence: { kind: "collection", key: "checkouts" },
    hydration: { phase: "deferred" },
    indexes: "_id, workspace",
    sync: { isDelta: true, deepFields: ["uncommitted", "level"] },
    feeds: ["checkouts.forTeam"],
    // A person's ask on a stuck checkout (lineSlice askCheckout) paints its told until the server's row carries it.
    localFirst: true,
  },
  // How far a merged pull request or a main commit has gone toward production
  // (deploys.md DP16), keyed by its `owner/repo#N`, `owner/repo@sha` or a bare
  // full sha (a landed run's commit, for its session's inbox card). Each pill
  // that names one feeds its own row, so delta.
  deployReach: {
    persistence: { kind: "collection", key: "deployReach" },
    hydration: { phase: "deferred" },
    sync: { isDelta: true, deepFields: ["targets"] },
    feeds: ["deployReach.get", "deployReach.many"],
  },
  // One commit's CI (ciVerdicts.show), keyed `owner/repo@sha`: our runner's verdicts (jobs, failing tests,
  // host) beside every GitHub run on it. Each CI mark and the commit's CI page feed their own row
  // (hooks/useCommitCi), so delta, capped like the detail collections.
  commitCi: {
    persistence: { kind: "collection", key: "commitCi" },
    hydration: { phase: "deferred" },
    sync: { isDelta: true, deepFields: ["runs"] },
    feeds: ["ciVerdicts.show"],
  },
  // The names a push put on its target and took off it (deploys.get `adds`,
  // `drops`, up to 500 each), keyed by the deploy's id: what an opened deploy
  // draws. A teamDeploys row carries only their counts. A row exists only for
  // a deploy a surface opened, fed by that surface (hooks/useDeployDetail) and
  // capped like the detail collections (lib/detailRows). `deploys.get` is not
  // listed as a feed: it answers a whole deploy, which pills read for more
  // than the names.
  deployDetails: {
    persistence: { kind: "collection", key: "deployDetails" },
    hydration: { phase: "deferred" },
    sync: { isDelta: true, deepFields: ["adds", "drops"] },
  },
  // What each commit a finished deploy lists added and removed, with its pull
  // request and branch (deployRefs.deployLines), keyed by the deploy's id: what a
  // Deploys card draws beside its rows. A teamDeploys row lists the commits
  // without them. A row exists only for a card a Deploys page showed, fed by that
  // page (hooks/useDeployLines) and capped like the detail collections
  // (lib/detailRows).
  deployLines: {
    persistence: { kind: "collection", key: "deployLines" },
    hydration: { phase: "deferred" },
    sync: { isDelta: true, deepFields: ["rows"] },
    feeds: ["deployRefs.deployLines"],
  },
  // A team's Ship runs on their way to main (workflow_runs.shippingRuns `runs`),
  // one row per run with its workspace: the Deploys page's Shipping column. Each
  // answer is the team's whole set (hooks/useSyncShipping prunes the rest).
  shippingRuns: {
    persistence: { kind: "collection", key: "shippingRuns" },
    hydration: { phase: "deferred" },
    indexes: "_id, workspace",
    sync: { isDelta: true, deepFields: ["node_statuses", "pr", "ci_verdict", "review_verdict", "merge"] },
    feeds: ["workflow_runs.shippingRuns"],
  },
  // Who pressed Ship on each of a team's recent change runs, merged ones
  // included (workflow_runs.shippingRuns `shippers`), keyed by the run's id:
  // what the Deploys page credits a commit to. Fed beside shippingRuns.
  shippingShippers: {
    persistence: { kind: "collection", key: "shippingShippers" },
    hydration: { phase: "deferred" },
    indexes: "_id, workspace",
    sync: { isDelta: true },
    feeds: ["workflow_runs.shippingRuns"],
  },
  // The flows view's collections (live flows, session flows) live beside this file.
  ...FLOW_SYNC_COLLECTIONS,
  // Everything that entered a workspace's line, one row per event (convex
  // lineTimeline.page): a moment, a judge's read, a finding, a problem opened or
  // merged or closed, an error, a replay, a run and its stations, a deploy. A
  // derived read model like lineOccurrences: each event names the rows it
  // touches and the web resolves them live. Polled and paged, never
  // subscribed (its reads churn with every finding), so delta.
  lineTimeline: {
    persistence: { kind: "collection", key: "lineTimeline" },
    hydration: { phase: "deferred" },
    indexes: "_id, at",
    sync: { isDelta: true },
    feeds: ["lineTimeline.page"],
  },
  // Every session the viewer owns, as a small directory the ⌘K palette
  // searches on the device (convex sessionIndex.page): title, what it began
  // as, its summary and project, when it last moved. The sessions cache keeps
  // about a month; this keeps them all, a few hundred bytes each. Paged,
  // never subscribed (the range spans every running session's heartbeat), so
  // delta. Rows the sessions cache also holds are read from there first.
  sessionIndex: {
    persistence: { kind: "collection", key: "sessionIndex" },
    hydration: { phase: "deferred" },
    sync: { isDelta: true },
    feeds: ["sessionIndex.page"],
  },
  // Try (line-workspace.md LW4): one row per case of a try, a step's edited
  // prompt run on a past case on the graph's machine. tryStep paints the
  // cases queued under their natural key (try:run), which the server rows
  // supersede; the daemon's reports move them. Per project, so delta.
  lineTries: {
    persistence: { kind: "collection", key: "lineTries" },
    hydration: { phase: "deferred" },
    localFirst: true,
    indexes: "_id, project_id",
    sync: { isDelta: true, altKey: "key", deepFields: ["old", "new", "refused", "pickup"] },
    feeds: ["lineActions.tries"],
  },
  // Every version of a pushed graph (each save is one), per drawn graph, and
  // whether the viewer can edit and try it (and on which machine, or why
  // not), keyed by the drawn graph's id. Delta: each graph feeds its own.
  lineGraphVersions: {
    persistence: { kind: "collection", key: "lineGraphVersions" },
    hydration: { phase: "deferred" },
    indexes: "_id, workflow_id",
    sync: { isDelta: true, deepFields: ["nodes", "changed"] },
    feeds: ["lineActions.versions"],
  },
  lineGraphEditability: {
    persistence: { kind: "collection", key: "lineGraphEditability" },
    hydration: { phase: "deferred" },
    sync: { isDelta: true, deepFields: ["files", "nodes"] },
    feeds: ["lineActions.editability"],
  },
  ...OPS_SYNC_COLLECTIONS,
  ...LIVE_SYNC_COLLECTIONS,
  ...DATA_SYNC_COLLECTIONS,
  // Published pages (artifacts). listForWeb returns the complete visible set
  // — own plus shareable teammates' — so snapshot. Rows have no server _id;
  // the feeder keys them by slug.
  artifacts: {
    persistence: { kind: "collection", key: "artifacts" },
    hydration: { phase: "deferred" },
    sync: {},
    feeds: ["artifacts.listForWeb"],
  },
  // What an embed needs to frame a published page (artifacts.embedInfo), any
  // page, owned or not, keyed by slug. Persisted so a page seen before frames
  // on the first paint after a reload. Delta: each embed feeds its own row.
  pageEmbeds: {
    persistence: { kind: "collection", key: "pageEmbeds" },
    sync: { isDelta: true },
    feeds: ["artifacts.embedInfo"],
  },
  // The pages a conversation published (conversationPages.list), one
  // row per conversation viewed, keyed by its Convex id: `pages` is the slugs
  // and when each joined. The pages themselves live in pageEmbeds. Delta:
  // each open conversation feeds its own row.
  conversationPages: {
    persistence: { kind: "collection", key: "conversationPages" },
    hydration: { phase: "deferred" },
    sync: { isDelta: true, deepFields: ["pages"] },
    feeds: ["conversationPages.list"],
  },
  // The anchor space, one row per scope key ("user" | "team:<id>"), keyed by
  // it. Delta so the scopes coexist; each push replaces its own row.
  anchorSpaces: {
    persistence: { kind: "collection", key: "anchorSpaces" },
    hydration: { phase: "deferred" },
    sync: { isDelta: true },
    feeds: ["anchors.getAnchorSpace"],
  },
  // Every anchor the viewer can see (their personal one + one per team), with
  // bot identity, scope name and coarse session state. listAnchors returns the
  // complete visible set, so snapshot. Feeds the global anchor chip/drawer, the
  // inbox's anchor marking and the /anchor page's scope switcher.
  // localFirst: a seat's clean chat (setAnchorCleanChat) paints from the
  // draft and holds until the echo.
  anchors: {
    persistence: { kind: "collection", key: "anchors" },
    hydration: { phase: "deferred" },
    localFirst: true,
    sync: {},
    feeds: ["anchors.listAnchors"],
  },
  // Every role the viewer can see, in their personal workspace and every team
  // (roleIcons.viewerRoles): the one home of a role's face and name fields
  // (name, given_name, avatar, icon). Faces read it by role id whichever
  // workspace is active; a session's `role` snapshot is only the cold-cache
  // fallback. The complete visible set, so a snapshot sync. A role edit
  // (updateOrgRole) shows on faces before the echo through its open org
  // intent, which lib/roleRows lays over these rows; the rows stay as the
  // server sent them.
  viewerRoles: {
    writtenBy: ["roleIcons", "orgRoles"],
    persistence: { kind: "collection", key: "viewerRoles" },
    hydration: { phase: "deferred" },
    sync: {},
    feeds: ["roleIcons.viewerRoles"],
  },
  // Cross-session message graph (crosstalk): one server-derived snapshot.
  // Singleton; the store's SYNC_REGISTRY strips the per-push generatedAt so an
  // unchanged graph doesn't wake subscribers.
  sessionThreads: {
    persistence: { kind: "meta", key: "sessionThreads" },
    hydration: { phase: "deferred", merge: "fill" },
    sync: { kind: "singleton" },
    feeds: ["sessionThreads.listSessionThreads"],
  },
  // The hosted assistant's wallet (wallet.mine, lib/wallet.ts WalletSummary):
  // plan, this period's cap, usage, holds and what is left, the top-up
  // balance, and recent cost per conversation. Settings > Plan and the shell's
  // usage meter paint it from the cache; a stale cache never clobbers a live one.
  wallet: {
    persistence: { kind: "meta", key: "wallet" },
    hydration: { phase: "deferred", merge: "fill" },
    sync: { kind: "singleton" },
    feeds: ["wallet.mine"],
  },
  // The org tree (people, roles, anchors, top sessions per parent): one
  // server-derived snapshot for the active workspace. Singleton; the store's
  // SYNC_REGISTRY strips generated_at so a no-op push doesn't wake the page.
  // Two feeds, one home: org.tree for the surfaces that draw sessions, and
  // org.roles (roles and seats, no session read) for the ones that only name
  // a role; ORG_SYNC_REGISTRY fills a roles-only push from the held tree.
  orgTree: {
    writtenBy: ["orgRoles", "orgSplit", "orgHandoff", "orgLineMerge", "orgTemplates", "orgTemplateLearning"],
    // Session tallies, the sessions' own clocks and states, presence, the
    // standing agents' pinned state and each role's day counters move with
    // every agent's turn (a roles-only push changed only `roles.counters`,
    // measured 2026-11-21); the 60 KB tree reaches disk for those on the
    // liveness flush. People rows are keyed by user_id, anchors by anchor_id,
    // roles and sessions by _id.
    persistence: {
      kind: "meta",
      key: "orgTree",
      rowKey: { people: "user_id", anchors: "anchor_id" },
      liveFields: [
        "people.counts", "people.total", "people.presence", "people.sessions.updated_at", "people.sessions.state",
        "roles.counts", "roles.total", "roles.counters", "roles.sessions.updated_at", "roles.sessions.state",
        "roles.standing.state", "roles.standing.state_line", "roles.standing.state_status", "roles.standing.state_at",
        "anchors.state", "anchors.state_line", "anchors.state_status", "anchors.state_at",
      ],
    },
    hydration: { phase: "deferred", merge: "fill" },
    sync: { kind: "singleton" },
    feeds: ["org.tree", "org.roles"],
  },
  // The company's flow signals and flags (org-staffing.md S3): one snapshot
  // for the active workspace, painted by the staffing pane and the node
  // badges. Same singleton shape as orgTree; generated_at is stripped.
  orgHealth: {
    persistence: { kind: "meta", key: "orgHealth" },
    hydration: { phase: "deferred", merge: "fill" },
    sync: { kind: "singleton" },
    feeds: ["org.health"],
  },
  // Staffing proposals (org-staffing.md S4): list rows for the active
  // workspace, capped at 50, and the changes of every proposal the pane has
  // opened (orgProposals.get). Both are windows, so delta: a workspace switch
  // or a get for one proposal never prunes the rest.
  orgProposals: {
    persistence: { kind: "collection", key: "orgProposals" },
    hydration: { phase: "deferred" },
    sync: { isDelta: true },
    feeds: ["orgProposals.list"],
  },
  orgProposalChanges: {
    persistence: { kind: "collection", key: "orgProposalChanges" },
    hydration: { phase: "deferred" },
    sync: { isDelta: true },
    indexes: "_id, proposal_id",
    feeds: ["orgProposals.get"],
  },
  // The org record (org-staffing.md S21): one entry per gesture for the
  // active workspace, newest first, and the rows of every entry a person has
  // unfolded (orgChanges.get). Both are windows, so delta, like the proposals
  // above: a role's filtered read or one entry's rows never prunes the rest.
  orgLog: {
    persistence: { kind: "collection", key: "orgLog" },
    hydration: { phase: "deferred" },
    sync: { isDelta: true },
    feeds: ["orgChanges.list"],
  },
  orgLogRows: {
    persistence: { kind: "collection", key: "orgLogRows" },
    hydration: { phase: "deferred" },
    sync: { isDelta: true },
    indexes: "_id, batch",
    feeds: ["orgChanges.get"],
  },
  // The long version of each person opened (org-people.md P4): about, the
  // projects they decide for, when the profile last changed. Keyed
  // "<team>:<user>" (store/orgProfile.ts); the short fields and reporting
  // lines stay on the tree's person row. localFirst: setOrgPersonProfile
  // writes `about` on the draft and the lock holds it until the echo.
  orgPersonDetails: {
    persistence: { kind: "collection", key: "orgPersonDetails" },
    hydration: { phase: "deferred" },
    localFirst: true,
    sync: { isDelta: true },
    feeds: ["orgPeople.person"],
  },
  // Timeline lanes. Both queries are windows (commits: 2×limit newest,
  // PRs: 50 by updated_at), so delta overlays accumulate history.
  commits: {
    persistence: { kind: "collection", key: "commits" },
    hydration: { phase: "deferred" },
    sync: { isDelta: true },
    // changesQueries.storyEvidence: a Changes story's commits, so its evidence
    // drawer paints from the same rows the /commit page reads.
    feeds: ["commits.getCommitBySha", "commits.getCommitsForConversation", "commits.webGet", "changesQueries.storyEvidence"],
  },
  // The PR page feeds one row into the same collection, so opening a PR paints
  // from whatever the timeline already cached and the single row refreshes it.
  // pull_requests.sessionCardPRs carries only the fields a chip draws; its
  // feeder lays them over the cached row (useSyncSessionCardBucket,
  // lib/cardPullRequestRows). A row only that feed wrote has no body.
  // `pullRequests` is the THIN list: a row's files (with their patches),
  // commits and checks live in pullRequestDetails (lib/detailRows). Rows
  // cached by a build that kept them on the row shed them here.
  pullRequests: {
    writtenBy: ["prShepherd"],
    persistence: { kind: "collection", key: "pullRequests" },
    hydration: { phase: "deferred" },
    sync: { isDelta: true },
    feeds: ["pull_requests.getPRsForTimeline", "pull_requests.getPRByNumber", "pull_requests.getPRsForConversation", "pull_requests.webGet", "pull_requests.sessionCardPRs"],
    hydrateRow: thinPullRequestRow,
  },
  // A pull request's files, commits and checks, keyed by its id: what its
  // page and an opened diff read. A row exists only for a pull request one of
  // them opened, fed by that surface's own query. Per window, like the rule
  // for the full row before the split (lib/cardPullRequestRows): the window
  // showing a pull request reads it live, and another window's copy may be
  // days old. Each array is compared by content: the server rewrites them
  // without moving a scalar this row carries. Bounded at hydration by
  // last-open recency (cacheRetention).
  pullRequestDetails: {
    persistence: { kind: "collection", key: "pullRequestDetails", perWindow: true },
    hydration: { phase: "deferred" },
    localFirst: false,
    sync: { isDelta: true, deepFields: ["files", "commits", "checks"] },
    feeds: ["pull_requests.getPRByNumber", "pull_requests.webGet"],
  },
  // Which sessions link which pull requests, and how strongly ("committed":
  // the session's own commit is on it; "observed": it sat on the branch): the
  // server's pull_request_sessions rows, for the sessions the inbox lists and
  // the one a window has open. Each answer is complete for the sessions it was
  // asked about, so its feeder prunes absent rows of exactly those sessions.
  // The cards' chips join these to pullRequests at read time.
  pullRequestSessions: {
    persistence: { kind: "collection", key: "pullRequestSessions" },
    hydration: { phase: "deferred" },
    sync: { isDelta: true },
    indexes: "_id, conversation_id",
    feeds: ["pull_requests.sessionCardPRs"],
  },
  // Code comments (review_comments): a comment on a file and line in a repo,
  // with or without a PR. Each feed is a window onto the table (one PR's set,
  // one commit's, one file's), so the overlay is a delta: absence in a payload
  // means "outside this window", never "deleted".
  codeComments: {
    persistence: { kind: "collection", key: "codeComments" },
    hydration: { phase: "deferred" },
    // A comment posted here renders from its optimistic stub, keyed by the
    // client_id it was created with; the server row carrying the same
    // client_id supersedes the stub when listForPR echoes it back.
    sync: { isDelta: true, altKey: "client_id" },
    // Resolve, reopen, edit and delete paint here first (resolveCodeCommentThread,
    // editCodeComment, deleteCodeComment) and are held until the echo.
    localFirst: true,
    indexes: "_id, pull_request_id, repository, file_path, created_at",
    feeds: ["codeComments.listForPR", "codeComments.listForRef", "codeComments.listForFile"],
  },
  // The server record of the viewer's composer quotes (convex quoteDrafts.ts),
  // fed per conversation on screen. Read-only here: the composer's batch
  // (reviewComments) is where a quote is written while it waits, and these
  // rows say what became of it once its message went: sent, then answered.
  quoteDrafts: {
    persistence: { kind: "collection", key: "quoteDrafts" },
    hydration: { phase: "deferred" },
    sync: { isDelta: true },
    indexes: "_id, conversation_id, client_id",
    feeds: ["quoteDrafts.listForConversation"],
  },
  // A project's update posts, each with its comment thread embedded, fed for
  // the project on screen (projectUpdates.webList returns its complete set,
  // so the feeder prunes absent rows of that project). A post renders from
  // its stub keyed by client_key until the row carrying it supersedes it.
  // Edits and deletes paint first and are held until the echo; the thread
  // and the server's clocks are replaced whole by the next push.
  projectUpdates: {
    persistence: { kind: "collection", key: "projectUpdates" },
    hydration: { phase: "deferred" },
    sync: { isDelta: true, altKey: "client_key", deepFields: ["comments"] },
    localFirst: true,
    unprotectedFields: ["comments", "edited_at", "updated_at", "created_at", "short_id"],
    indexes: "_id, project_id",
    feeds: ["projectUpdates.webList"],
  },
  // A repo's icon as the viewer sees it (projects.listRepoIcons): the viewer's
  // own rows and the rows of teammates whose sessions in that repo the viewer
  // can already see. A SNAPSHOT: the query returns the complete visible set, so
  // a row absent from a push is gone. A pick paints a stub whose `_id` is the
  // row's `client_key` (`${user_id}|${repo_key}`); the server row carrying that
  // key supersedes it. Sessions look their repo up here (lib/repoIconRows), so
  // no card runs a query of its own.
  userRepoIcons: {
    writtenBy: ["projects"],
    persistence: { kind: "collection", key: "userRepoIcons" },
    hydration: { phase: "deferred" },
    localFirst: true,
    sync: { altKey: "client_key" },
    unprotectedFields: ["updated_at"],
    indexes: "_id, repo_key",
    feeds: ["projects.listRepoIcons"],
  },
  // Git activity as first class events (git_events): one row per commit,
  // push, PR change, review, check result or code comment. Every feed is a
  // window (a team page, one conversation, one PR), so the overlay is a
  // delta: absence in a payload means "outside this window", never "deleted".
  // Not workspace scoped — access is decided server side by team membership
  // or by the linked conversation, and a row carries no `workspace` key.
  externalEvents: {
    persistence: { kind: "collection", key: "externalEvents" },
    hydration: { phase: "deferred" },
    sync: { isDelta: true },
    indexes: "_id, team_id, conversation_id, pr_id, task_id, repository, created_at",
    feeds: [
      "externalEvents.listForTeam",
      "externalEvents.listForConversation",
      "externalEvents.listForPR",
      "externalEvents.listForTask",
      "externalEvents.listForPlan",
      "externalEvents.listForProject",
      "externalEvents.listForRepository",
    ],
  },
  // The Prompts page (convex userSends.teamDay): what the team's people typed
  // into sessions, one team day per answer. Keyed `ps:<message id>`, a client
  // key, so the feeder's dropAbsent removes a row from disk when its session
  // stops being visible. Delta: each answer is complete for its own day only.
  teamPrompts: {
    persistence: { kind: "collection", key: "teamPrompts" },
    hydration: { phase: "deferred" },
    sync: { isDelta: true },
    indexes: "_id, team_id, date",
    feeds: ["userSends.teamDay"],
  },
  // The Changes page (docs/proposals/changes-page.md 8.3). Team-only rows
  // with no `workspace` key: the server gates every read on membership, and
  // nothing private is ever written into them. Stories and editions come in
  // date windows, so delta; their feeder prunes the days an answer covered
  // whole, since a rebuild deletes a story whose key disappeared (a story's
  // _id is never reused, so the exclude tombstone that prune plants never
  // hides a later row). Live surfaces and In the works describe now for one
  // repository, so delta: each answer is complete for its repository, and
  // its feeder drops the rows of that repository it lacks (dropAbsent, no
  // tombstone, the ids are composed) while other repositories stay cached.
  changeStories: {
    persistence: { kind: "collection", key: "changeStories" },
    hydration: { phase: "deferred" },
    sync: { isDelta: true },
    indexes: "_id, team_id, repository, date, area",
    feeds: ["changesQueries.listStories"],
  },
  changeEditions: {
    persistence: { kind: "collection", key: "changeEditions" },
    hydration: { phase: "deferred" },
    sync: { isDelta: true },
    indexes: "_id, team_id, repository, scope, date",
    feeds: ["changesQueries.listEditions"],
  },
  changeLive: {
    persistence: { kind: "collection", key: "changeLive" },
    hydration: { phase: "deferred" },
    sync: { isDelta: true },
    indexes: "_id, team_id, repository, surface",
    feeds: ["changesQueries.liveStatus"],
  },
  changeWorks: {
    persistence: { kind: "collection", key: "changeWorks" },
    hydration: { phase: "deferred" },
    sync: { isDelta: true },
    indexes: "_id, team_id, kind",
    feeds: ["changesQueries.inTheWorks"],
  },
  // The sessions behind one story, for its evidence drawer: each session's
  // headline and, when its owner shares it in full, its turns. Keyed
  // `<story>|<conversation>`. Delta and never pruned: a session the gate drops
  // leaves the story's own conversation_ids on the next rebuild, and the
  // drawer reads only the ids the story still names. `turns` compares deep, so
  // an owner who now shares less clears them from the cache on the next answer.
  changeStorySessions: {
    persistence: { kind: "collection", key: "changeStorySessions" },
    hydration: { phase: "deferred" },
    sync: { isDelta: true, deepFields: ["turns"] },
    indexes: "_id, team_id, story_id",
    feeds: ["changesQueries.storySessions"],
  },
  // The daemon-side fleet (managed_sessions). listActiveSessions is the
  // COMPLETE live set (24h heartbeat window) — snapshot, so a session that
  // stops heartbeating leaves. Readers additionally hide rows whose
  // last_heartbeat is stale, so a persisted row can't outlive its window.
  // Daemon commands a store action asked for (hibernate, restart, device
  // move, account switch, a line file edit), keyed by the action's request id, plus the extra
  // rows of a restart or move (the kill, a remote move's later resume) keyed
  // by command id. results settles request ids; forConversation narrates the
  // open conversation's pipeline. The action's intent (where a move goes,
  // which account a switch picks) is local, so the echo must not blank it.
  sessionCommands: {
    persistence: { kind: "collection", key: "sessionCommands", perWindow: true },
    sync: { isDelta: true, preserveFields: ["kind", "conversation_id", "to_device_id", "to_remote", "to_label", "profile", "email", "started_at", "confirmed_at", "project_id", "edits", "keys", "backend", "op", "message_ts"] },
    feeds: ["sessionCommands.results", "sessionCommands.forConversation"],
  },
  managedSessions: {
    persistence: { kind: "collection", key: "managedSessions" },
    hydration: { phase: "deferred" },
    sync: {},
    feeds: ["managedSessions.listActiveSessions"],
  },
  // One row per device, fed by a subscription per device (getMine), so each
  // answer is that device's row alone: a delta. Rows of a removed device stay
  // and are never shown; readers join reports onto the device roster.
  machineResources: {
    persistence: { kind: "collection", key: "machineResources" },
    hydration: { phase: "deferred" },
    sync: { isDelta: true },
    feeds: ["machineResources.getMine"],
  },
  // The work queue (convex/workQueue.ts): each queued session's place, by
  // conversation id. The one home of a place: the inbox card's "Queued · Nth",
  // the composer's stuck-send heal and the order of /resources all read it.
  // Fed on the sync host while the work_queue feature is on; not persisted,
  // since a stale place would say a started session is still waiting. A drag
  // and Start now rewrite it on the draft (moveQueuedStart, startQueuedNow)
  // with no lock: the server renumbers on its own (the drain starts a row, a
  // row joins ahead), so its next answer always wins over the draft's guess.
  workQueuePlaces: {
    sync: { kind: "singleton" },
    feeds: ["workQueue.places"],
  },
  // The rows and machine room states /resources draws (workQueue.list), fed
  // by the page itself. Each row's order comes from workQueuePlaces.
  workQueue: {
    sync: { kind: "singleton" },
    feeds: ["workQueue.list"],
  },
  migrationCandidates: {
    persistence: { kind: "meta", key: "migrationCandidates" },
    hydration: { phase: "deferred", merge: "fill" },
    sync: { kind: "list" },
    feeds: ["sessionMigrations.candidates"],
  },
  migrationBatches: {
    persistence: { kind: "meta", key: "migrationBatches" },
    hydration: { phase: "deferred", merge: "fill" },
    sync: { kind: "list", rowKey: "batch_id" },
    localFirst: true,
    unprotectedFields: ["rows", "queued", "cancelled", "state"],
    feeds: ["sessionMigrations.listBatches"],
  },
  // Dry runs of session moves the offload review asked for, the last few
  // minutes of them (convex/moveRehearsals.ts). The whole recent set each push.
  moveRehearsals: {
    persistence: { kind: "meta", key: "moveRehearsals" },
    hydration: { phase: "deferred", merge: "fill" },
    sync: { kind: "list", rowKey: "_id" },
    feeds: ["moveRehearsals.listMine"],
  },
  // Aggregate CPU/memory over the last 2h — a recomputed list, not rows.
  sessionMetricsAggregate: {
    persistence: { kind: "meta", key: "sessionMetricsAggregate" },
    hydration: { phase: "deferred", merge: "fill" },
    sync: { kind: "list" },
    feeds: ["managedSessions.getAggregateMetrics"],
  },
  // Pending tool-permission requests, per conversation. Each conversation's
  // push is the complete pending set for THAT conversation, so the feeder
  // syncs with pruneAbsentScope for it (a resolved permission leaves the
  // pending query and must leave the store). Persisted so the decision queue
  // paints permission cards at boot; readers hide rows past the 2h window.
  // localFirst: approve/deny (store resolvePermission) removes the row, and
  // the exclude it plants keeps a racing push from bringing the card back.
  pendingPermissions: {
    persistence: { kind: "collection", key: "pendingPermissions" },
    hydration: { phase: "deferred" },
    localFirst: true,
    indexes: "_id, conversation_id",
    sync: { isDelta: true },
    feeds: ["permissions.getPendingPermissions"],
  },
  // The viewer's saved approvals and denies (permission_rules), listed in
  // Settings > Approvals. permissionRules.list answers the complete set, so
  // a snapshot (absence means removed). localFirst: Remove deletes the row on
  // the draft and rides removePermissionRule to permissionRules.remove.
  permissionRules: {
    persistence: { kind: "collection", key: "permissionRules" },
    hydration: { phase: "deferred" },
    localFirst: true,
    // A stub from Settings carries the same rule_key the server row answers
    // with, so the row supersedes it instead of drawing beside it.
    sync: { altKey: "rule_key" },
    feeds: ["permissionRules.list"],
  },
  // Suggestions for a session: what guests and teammates proposed for one of
  // the owner's sessions (guestSuggestions.listPending, the cards above the
  // owner's composer), and a teammate's own with what became of each
  // (teamSuggestions.listMine). localFirst like pendingPermissions: Send,
  // Dismiss or Withdraw removes the row, and the exclude it plants keeps a
  // racing push from bringing the card back. A proposed answer paints a stub
  // keyed by client_key that the server row supersedes.
  guestSuggestions: {
    persistence: { kind: "collection", key: "guestSuggestions" },
    hydration: { phase: "deferred" },
    localFirst: true,
    indexes: "_id, conversation_id",
    sync: { isDelta: true, altKey: "client_key" },
    feeds: ["guestSuggestions.listPending", "teamSuggestions.listMine"],
  },
  // Delivery status of the viewer's in-flight message per conversation
  // (getConversationPendingMessage). One row keyed by conversation id;
  // transient — never persisted (a reload re-derives it).
  pendingMessageStatus: {
    // inflight (every waiting row, the shared queue) and delivered (rows
    // whose echo may still be on its way) change while the primary row's
    // scalars stay put: a new queued message, a reorder, a merge, a delivery.
    // The engine skips nested arrays unless asked to compare them.
    sync: { isDelta: true, deepFields: ["inflight", "delivered"] },
    feeds: ["pendingMessages.getConversationPendingMessage"],
  },
  // The message feed (getMessageFeed): the viewer's and teammates' user
  // messages, keyed by message id. The newest page rides a live subscription
  // and older pages arrive as one-shot fetches; every page overlays (delta),
  // like feedConversations. Paging cursors live in feedCursors/feedHasMore
  // under "msg:<filter>:<team id or personal>". A "my" view is the rows with is_own; from_agent marks
  // the prompts an agent wrote (server-derived), which the People/Mine views
  // drop. A row cached before from_agent existed reads as human until the live
  // page or a refetch replaces it. The feed covers one workspace at a time and
  // each row carries its conversation's workspace, so it reads through
  // useWorkspaceCollection; a row cached before that key existed lists nowhere
  // until the live page restamps it.
  messageFeed: {
    persistence: { kind: "collection", key: "messageFeed" },
    hydration: { phase: "deferred" },
    indexes: "_id, timestamp",
    sync: { isDelta: true },
    listed: (row: any) => !!row?.workspace,
    feeds: ["conversations.getMessageFeed"],
  },
  // What the viewer typed into sessions (userSends.mine): one row per send,
  // `ms:<message id>`, newest first, with a 600-char snippet and the session
  // it went to. The Messages feed reads it. A live tail and one-shot older
  // pages overlay it (delta); hydration keeps the newest rows
  // (COLLECTION_RETENTION), so the cache is contiguous from the top and
  // paging resumes below the oldest held row.
  mySends: {
    persistence: { kind: "collection", key: "mySends" },
    hydration: { phase: "deferred" },
    indexes: "_id, timestamp",
    sync: { isDelta: true },
    feeds: ["userSends.mine"],
  },
  // Server matches for a Messages feed search (userSends.searchMine), keyed
  // `<query>\u0000<row id>` with the query on `q`. Kept apart from mySends:
  // a match older than the cached window would break its contiguity.
  // Transient: a reload searches again.
  mySendSearch: {
    sync: { isDelta: true },
    feeds: ["userSends.searchMine"],
  },
  // The whole text of a send the feed opened (userSends.fullText), keyed by
  // message id. Transient: the row's snippet is what persists.
  mySendText: {
    sync: { isDelta: true },
    feeds: ["userSends.fullText"],
  },
  // The reply Claude Code is writing in the open conversation
  // (replyStreams.get), keyed by conversation id, with the browser's receipt
  // time as `received_at` (hooks/useSyncReplyStream). Never persisted: a
  // reload asks again, and a cached partial reply is a lie once it lands.
  replyStreams: {
    sync: { isDelta: true },
    feeds: ["replyStreams.get"],
  },
  // The viewer's device roster (listDevices), keyed by device_id. Persisted so
  // /capabilities, device chips and the terminal picker paint at boot. The
  // path-seeding gate (pathOnMyMachines) reads it only once a LIVE push has
  // landed (machineRosterLive) — a stale roster must not veto a freshly cloned
  // path — so persistence helps display and never the gate.
  machineRoster: {
    // Every daemon beat moves its sync telemetry, and the server orders the
    // roster by last_seen, so the list also reorders; those reach disk on the
    // liveness flush.
    persistence: {
      kind: "meta",
      key: "machineRoster",
      rowKey: "device_id",
      liveFields: [
        "last_seen", "online", "pending_sync_count", "oldest_pending_ms", "pending_sync_messages",
        "pending_sync_conversations", "sync_no_progress_ms", "loop_freeze_ms", "loop_freeze_1h_ms",
        "loop_freeze_max_ms", "loop_freeze_top",
      ],
    },
    feeds: ["devices.listDevices"],
  },
  // Team machines on the viewer's teams, with members and load
  // (teamHosts.list, the complete set). Persisted so Settings and the machine
  // menu paint the cached rows on open; joins and removals write through the
  // same-named dispatch side effects (joinTeamMachine, removeTeamMachineMember).
  teamMachines: {
    persistence: { kind: "meta", key: "teamMachines" },
    feeds: ["teamHosts.list"],
    writtenBy: ["teamHosts"],
  },
  // The viewer's notification list (notifications.list, the complete recent
  // set, so a snapshot). Persisted so the phone's Notifications tab and its
  // badge paint the cached list on open instead of a skeleton.
  notifications: {
    writtenBy: ["notifications"],
    persistence: { kind: "collection", key: "notifications" },
    hydration: { phase: "deferred" },
    localFirst: true,
    sync: {},
  },
  // Whether calling is configured (calls.getCallConfig): LiveKit behind the
  // deployment and the teams that have calls on. Every call control is gated
  // on it, so it is cached: a face card draws Join huddle on first paint, not
  // after the call chunk, auth and this query land. useCallSync feeds it everywhere.
  callConfig: {
    persistence: { kind: "meta", key: "callConfig" },
    hydration: { phase: "deferred", merge: "fill" },
    sync: { kind: "singleton" },
    feeds: ["calls.getCallConfig"],
  },
  // The flags a person flips from inside a huddle (calls.setRoomLocked,
  // calls.setRoomTranscribeOff, Record and Stop through
  // callRecordings.startRecording / stopRecording), one row per live room
  // keyed by room_key. Their
  // one home: calls.getLiveRooms carries them, and useCallSync files them here
  // and the roster in `liveRooms`. Snapshot (the feed is the complete set of
  // live rooms, so an ended room's row goes), never persisted (a huddle is
  // re-derived on every load). localFirst: setRoomLocked / setRoomTranscribeOff
  // flip the draft and ride the same-named dispatch side effects, and a push
  // computed before the write committed cannot flap the control back.
  // transcribe_off_at is a server clock: the draft stamps its own so this
  // window's scribe can tell the opt-out is aimed at its run, and the server's
  // stamp replaces it. `recording` is the server's alone: a run can begin and
  // end between two pushes, so a lock waiting for the pressed value could wait
  // for ever. The press paints it and every push corrects it, and the press in
  // flight (hooks/useRoomRecording) carries the mark across the round trip.
  // The run behind the flag rides the same row, flat (recording_status, who
  // pressed, the clock's time 0, whether a press could work and why not, when
  // a saving run was stopped, whether its video goes to the public link): the room's
  // recording has this one home, and every mark, the Record button and the
  // notice read it. All the server's, none locked, like `words_public` (the
  // live record's public link is on: the words go out as they are written).
  callRooms: {
    sync: {},
    localFirst: true,
    unprotectedFields: [
      "transcribe_off_at",
      "words_public",
      "recording",
      "recording_status",
      "recording_run_id",
      "recording_by_id",
      "recording_by_name",
      "recording_requested_at",
      "recording_started_at",
      "recording_configured",
      "recording_unavailable",
      "recording_stop_requested_at",
      "recording_video_shared",
    ],
    feeds: ["calls.getLiveRooms"],
  },
  // What the stage of the huddle I'm seated in holds beside faces and screen
  // shares (convex/callStage.ts): boards, sheets, docs, pages, objects pinned
  // for the room to look at and edit together. One row per pin keyed
  // `<room_key>|<ref>`, fed by useStagePins in the window showing the stage.
  // Snapshot: the feed is the room's complete set. localFirst: pinToStage /
  // unpinFromStage paint at once and ride the same-named dispatch effects.
  // Never persisted: a pin belongs to the huddle.
  // The browser tabs each of the viewer's sessions has open right now, one
  // row per (machine, session), as the machine's daemon reports them
  // (convex/browserTabs.ts). Read by the inbox's Browser view. Snapshot: the
  // feed is the viewer's complete set. Never persisted: a cached tab list is
  // stale the moment the page reloads.
  browserTabs: {
    sync: {},
    feeds: ["browserTabs.webList"],
  },
  callStagePins: {
    sync: {},
    localFirst: true,
    unprotectedFields: ["title", "doc_type", "readable", "pinned_by_name", "pinned_by_agent", "pinned_by_session"],
    feeds: ["callStage.listPins"],
  },
  // Who is waiting at the door of the room I'm seated in (calls.getRoomKnocks,
  // teammates and guests in one list), fed by useCallSync in every window.
  // A localFirst list keyed by from_user: answering a guest (store
  // admitGuestKnock / denyGuestKnock / removeCallGuest) takes the knock off
  // on the draft, and the lock holds it off through pushes computed before
  // the answer landed, and puts it back if the server refuses. Never
  // persisted: a knock is a moment.
  roomKnocks: {
    sync: { kind: "list", rowKey: "from_user" },
    localFirst: true,
    feeds: ["calls.getRoomKnocks"],
  },
  // Guests waiting on the viewer's own links at a room nobody is in
  // (callGuests.listGuestsWaiting), fed by useCallSync in every window like
  // the door: what the "is waiting to join" toast and the Live now row read.
  // The feed is the complete set, replaced whole on every push; nothing here
  // is the client's to change (joining the room is what answers it). Never
  // persisted: somebody at a door is a moment.
  guestsWaiting: {
    sync: { kind: "list", rowKey: "guest_id" },
    feeds: ["callGuests.listGuestsWaiting"],
  },
  // A room's open guest links (callGuests.listGuestLinks), keyed by link id:
  // the invite panel draws them, and whether the feed answers at all (null
  // for somebody who may not invite into the room) decides who is offered
  // invite and remove. Fed per room while a stage or the panel is open
  // (hooks/useGuestLinks), and each push is that room's complete set, so it
  // syncs as a delta pruned to the room. Never persisted: an open link is a
  // moment's answer, and the panel asks again when it opens.
  guestLinks: {
    sync: { isDelta: true },
    feeds: ["callGuests.listGuestLinks"],
  },
  // A call's video, as callRecordings.webCallRecordings answers it: one row
  // per recorded file in `callRecordings` (keyed by the recording's id, each
  // carrying its transcript_id), and the facts about the call itself (its
  // clock, whether its share link hands out the video) in `callRecordingCalls`,
  // keyed by transcript id. One feeder fills both (hooks/useRoomRecording
  // useCallRecordings), mounted by whatever shows the call's video: the call
  // page, its share popover and every `cl-42@12:34` frame. Each push is the
  // call's complete set of files, so it syncs as a delta pruned to the call,
  // and the feeder lets go of the exclude tombstones the push has answered.
  // localFirst: a deleted run leaves the page in the same frame (its rows go
  // on the draft and the exclude tombstones hold them out of a push computed
  // before the delete committed), and the share switch moves on the press
  // (a field lock on video_shared). Never persisted: every row carries a URL
  // signed for one window, so a cached row would be a dead link by the next
  // load; the call page asks again when it opens.
  callRecordings: {
    sync: { isDelta: true },
    localFirst: true,
    feeds: ["callRecordings.webCallRecordings"],
  },
  // `deleted_here_at` is this window's own mark that it deleted a run of the
  // call (store deleteCallRecording): the server never sends it, so a push
  // keeps it (preserveFields) and it holds no lock waiting for an echo
  // (unprotectedFields). A refused delete clears it.
  callRecordingCalls: {
    sync: { isDelta: true, preserveFields: ["deleted_here_at"] },
    localFirst: true,
    unprotectedFields: ["deleted_here_at"],
    feeds: ["callRecordings.webCallRecordings"],
  },
  // The pictures of a call on public links (`cast call snap --share`), one row
  // per picture keyed by its share id, each carrying its transcript_id: the
  // call page lists them under its share control. Fed by the same answer as
  // the call's files (webCallRecordings `frame_shares`), the call's complete
  // set each time, so a delta pruned to the call. localFirst: taking one down
  // (store deleteCallFrameShare) drops the row on the draft, and its exclude
  // tombstone holds it out of a push computed before the delete committed.
  // Never persisted, like the files beside it.
  callFrameShares: {
    sync: { isDelta: true },
    localFirst: true,
    feeds: ["callRecordings.webCallRecordings"],
  },
  // The viewer's calls and recordings (transcripts.webListCalls, the newest
  // page) and each call opened (transcripts.webGetCall, keyed by transcript
  // id, segments included). Persisted so the phone's Record list and a
  // recording's page open on what they showed last; the recording_url is a
  // storage URL, stable across sessions (unlike a call video's signed one).
  // The list is a delta overlay so a shorter page never prunes the longer one;
  // each answer prunes only the window it covers (useCallList). Every reader
  // goes through useCallList. The detail has no `feeds`: the call stage and
  // a transcript embed still read webGetCall live, straight off the query.
  callList: {
    persistence: { kind: "collection", key: "callList" },
    hydration: { phase: "deferred" },
    sync: { isDelta: true, incomingLiftsExcludes: true },
    feeds: ["transcripts.webListCalls"],
  },
  // The meeting bots the viewer sent (meetingBots.listMine, newest first): the
  // calls page's meeting link field lists the ones still on their way in.
  // Snapshot: the answer is the viewer's newest bots whole. localFirst: Send
  // paints a stub keyed by its client_key, which the server row carries back
  // (altKey), and Remove flips status on the draft (store/meetingBotsSlice.ts).
  meetingBots: {
    persistence: { kind: "collection", key: "meetingBots" },
    hydration: { phase: "deferred" },
    localFirst: true,
    // The server moves these on its own (Recall's webhooks), never waiting on a press.
    unprotectedFields: ["status_words", "transcript_id", "updated_at"],
    sync: { altKey: "client_key" },
    feeds: ["meetingBots.listMine"],
    writtenBy: ["meetingBots"],
  },
  // Outside agents connected to the viewer's account over MCP
  // (mcpAuth.listConnections): OAuth grants and cast tokens seen reading
  // through /mcp. Snapshot: the answer is the whole set, so a disconnected one
  // is gone on the next push. Read only on Settings › Connected agents, which
  // feeds it; Disconnect drops the row on the draft (store/agentConnectionsSlice.ts).
  mcpConnections: {
    sync: {},
    localFirst: true,
    unprotectedFields: ["last_used_at"],
    feeds: ["mcpAuth.listConnections"],
  },
  // The viewer's upcoming meetings with links from their connected Google
  // Calendar (meetingCalendar.listUpcoming, soonest first). Snapshot: the
  // answer is the whole upcoming window. localFirst: a meeting's switch
  // (choice) paints on the press; the calendar's own facts move on the sweep.
  meetingCalendarEvents: {
    persistence: { kind: "collection", key: "meetingCalendarEvents" },
    hydration: { phase: "deferred" },
    localFirst: true,
    unprotectedFields: ["title", "starts_at", "ends_at", "meeting_url", "platform", "meet_id", "updated_at"],
    sync: {},
    feeds: ["meetingCalendar.listUpcoming"],
    writtenBy: ["meetingCalendar"],
  },
  // The viewer's meeting bot settings as one row (meetingCalendar.getSettings):
  // whether a calendar is connected, and join-all, which paints on the press.
  meetingBotSettings: {
    persistence: { kind: "collection", key: "meetingBotSettings" },
    hydration: { phase: "deferred" },
    localFirst: true,
    unprotectedFields: ["calendar"],
    sync: {},
    feeds: ["meetingCalendar.getSettings"],
    writtenBy: ["meetingCalendar"],
  },
  // One call with its segments (transcripts.webGetCall). localFirst for a
  // voice note's speaker corrections (assignCallSpeaker, confirmCallSpeaker,
  // moveCallLineSpeaker): they assign `speakers` and `segments` whole on the
  // draft, and the field locks hold them over a push computed before the
  // write committed, until the server's echo matches by value (the server
  // sends speakers in wireSpeakers shape, so it does). `routes` is left
  // unprotected: setCallAgentFace edits a route in place, and a live call's
  // route watermarks move under any lock. `speakers` and `segments` are
  // compared by content: a correction made on another device changes only
  // them, and a push whose scalars all match would otherwise be dropped. A
  // live call's push differs in last_seq first, so it never pays for that.
  callDetails: {
    persistence: { kind: "collection", key: "callDetails" },
    hydration: { phase: "deferred" },
    localFirst: true,
    unprotectedFields: ["routes"],
    sync: { isDelta: true, deepFields: ["speakers", "segments", "notes"] },
    writtenBy: ["transcripts"],
  },
  clientState: {
    persistence: { kind: "meta", key: "clientState" },
    dispatchTable: { table: "client_state", kind: "singleton" },
  },
  // This client's own last-focused conversation — the boot-restore source.
  // Local-only on purpose (no dispatchTable): the per-user synced pointer
  // (clientState.current_conversation_id) is writable by every client and kept
  // poisoning the desktop's restore; this key never leaves the device.
  // Hydrated manually: the restore block also reseeds currentSessionId from it.
  lastFocusedConversationId: {
    persistence: { kind: "meta", key: "lastFocusedConversationId" },
    hydration: "manual",
  },
  // Persisted twin of the in-memory liveInboxIds Set — the server-authoritative
  // active-inbox id set. A plain string array (the native store JSON-serializes
  // meta blobs; Sets don't survive, and the generic object-union hydration merge
  // would wreck one anyway). Hydrated manually: the boot block seeds
  // liveInboxIds from it so the FIRST painted frame filters the never-prune
  // cache down to the last-known authoritative set instead of flashing cruft.
  liveInboxIdList: {
    persistence: { kind: "meta", key: "liveInboxIdList" },
    hydration: "manual",
  },
  // Team-mode twin of liveInboxIdList, keyed by team id (see inboxStore's
  // teamInboxIdSnapshot doc). Manual for the same reason: the boot block seeds
  // the in-memory teamInboxIds Set from it, guarded by scope + active team.
  teamInboxIdSnapshot: {
    persistence: { kind: "meta", key: "teamInboxIdSnapshot" },
    hydration: "manual",
  },
  _lastViewedAt: {
    persistence: { kind: "meta", key: "_lastViewedAt" },
  },
  // Recently-visited rail (sessions, chip views, pages) — device-local on
  // purpose: what you opened on this machine is this machine's history.
  recentVisits: {
    persistence: { kind: "meta", key: "recentVisits" },
  },
  _seenUpToAt: {
    persistence: { kind: "meta", key: "_seenUpToAt" },
  },
  _seenMessageCount: {
    persistence: { kind: "meta", key: "_seenMessageCount" },
  },
  pendingMessages: {
    persistence: { kind: "meta", key: "pendingMessages" },
  },
  // Blocked-banner revive stamps (session id → requested-at). Persisted so a
  // reload mid-revive doesn't flash the fleet back to "blocked" while the
  // daemon is still restarting it; entries expire by TTL, never synced.
  blockedReviveRequestedAt: {
    persistence: { kind: "meta", key: "blockedReviveRequestedAt" },
  },
  pending: {
    persistence: { kind: "meta", key: "pending" },
  },
  drafts: {
    persistence: { kind: "meta", key: "drafts" },
  },
  queuedMessages: {
    persistence: { kind: "meta", key: "queuedMessages" },
  },
  // Inline-review quotes and their notes, per conversation (or `doc:<id>`).
  // A note the user typed is a draft of their next message: persisted like
  // `drafts` so a reload or a navigation never loses it.
  reviewComments: {
    persistence: { kind: "meta", key: "reviewComments" },
  },
  recentProjects: {
    persistence: { kind: "meta", key: "recentProjects" },
    hydration: { phase: "deferred" },
  },
  recentProjectsByDevice: {
    persistence: { kind: "meta", key: "recentProjectsByDevice" },
    hydration: { phase: "deferred" },
  },
  // Collapse/expand state is CRITICAL, not deferred: these are tiny boolean
  // maps, and hydrating them after first paint meant every boot painted all
  // sections expanded (hundreds of stashed rows) for a frame, then snapped
  // them collapsed. The deferred phase is for heavy list-view data only.
  // Legacy: the folds a device kept for itself before they were shared
  // (clientState.ui.inbox_folds). Still read at boot as inboxFoldsOf's
  // fallback, never written.
  collapsedSections: {
    persistence: { kind: "meta", key: "collapsedSections" },
  },
  // localFirst on a list or singleton: an action's change to a row's field
  // (or a list's membership) is locked until the server echoes it, and lifted
  // with its value restored if the server refuses. The engine diffs the slice
  // before and after the action, so actions may mutate rows in place or
  // replace them.
  teams: {
    writtenBy: ["teams"],
    persistence: { kind: "meta", key: "teams" },
    localFirst: true,
    // createTeam's stub row is superseded by the server row carrying its id
    // as client_key.
    sync: { kind: "list", altKey: "client_key" },
  },
  teamMembers: {
    writtenBy: ["teams"],
    // Presence moves on every teammate's heartbeat and conversation switch;
    // the roster reaches disk for those on the liveness flush. No local
    // action writes these fields (role, profile and removal go at once).
    persistence: {
      kind: "meta",
      key: "teamMembers",
      liveFields: [
        "daemon_last_seen", "last_heartbeat", "last_seen", "presence_input_at", "presence_state",
        "viewing_conversation_id", "viewing_since", "recent_session_updated", "recent_session_messages",
      ],
    },
    localFirst: true,
    sync: { kind: "list" },
  },
  feedConversations: {
    persistence: { kind: "meta", key: "feedConversations" },
  },
  feedHasMore: {
    persistence: { kind: "meta", key: "feedHasMore" },
  },
  feedCursors: {
    persistence: { kind: "meta", key: "feedCursors" },
  },
  syncMeta: {
    persistence: { kind: "meta", key: "syncMeta" },
  },
  docProjectPaths: {
    persistence: { kind: "meta", key: "docProjectPaths" },
    hydration: { phase: "deferred" },
  },
  favorites: {
    persistence: { kind: "meta", key: "favorites" },
    hydration: { phase: "deferred" },
  },
  bookmarks: {
    writtenBy: ["bookmarks"],
    persistence: { kind: "meta", key: "bookmarks" },
    hydration: { phase: "deferred" },
    localFirst: true,
    // A fresh bookmark is a stub (temp_<message id>) until the server row
    // lands; both share the message id.
    sync: { kind: "list", rowKey: "message_id" },
  },
  tabs: {
    persistence: { kind: "meta", key: "tabs" },
    dispatchFieldTable: "client_state",
  },
  activeTabId: {
    persistence: { kind: "meta", key: "activeTabId" },
    dispatchFieldTable: "client_state",
  },
  sidePanelSessionId: {
    persistence: { kind: "meta", key: "sidePanelSessionId" },
  },
  // The signed-in user record, without the skills catalog (userSkills).
  currentUser: {
    writtenBy: ["users"],
    persistence: { kind: "meta", key: "currentUser" },
    // Singleton record, not a collection: never union stale cached fields into
    // a freshly-synced user — only fill a still-empty slot (palette/cold start).
    hydration: { merge: "fill" },
    localFirst: true,
    sync: { kind: "singleton" },
  },
  // The skills catalog the slash menus read (users.getMySkills): the raw JSON,
  // hundreds of KB for a heavy user, changing only when a daemon reports new
  // skills. Its own key and query so a daemon stamp on the user row does not
  // re-send it. Persisted so a window paints its slash menu from disk before
  // the feeder answers (the palette window, the phone between launches).
  userSkills: {
    persistence: { kind: "meta", key: "userSkills" },
    hydration: { merge: "fill" },
    sync: { kind: "scalar" },
    feeds: ["users.getMySkills"],
  },
} as const satisfies Record<string, ClientSyncRegistryEntry>;

export type ClientSyncStoreKey = keyof typeof CLIENT_SYNC_REGISTRY;
export type ClientSyncCollectionStoreKey = {
  [K in ClientSyncStoreKey]: (typeof CLIENT_SYNC_REGISTRY)[K] extends { readonly persistence: { readonly kind: "collection" } } ? K : never
}[ClientSyncStoreKey];
export type ClientSyncMetaStoreKey = {
  [K in ClientSyncStoreKey]: (typeof CLIENT_SYNC_REGISTRY)[K] extends { readonly persistence: { readonly kind: "meta" } } ? K : never
}[ClientSyncStoreKey];

const registryEntries = Object.entries(CLIENT_SYNC_REGISTRY) as Array<
  [ClientSyncStoreKey, ClientSyncRegistryEntry]
>;

export const COLLECTION_STORE_KEYS = registryEntries
  .filter(([, entry]) => entry.persistence?.kind === "collection")
  .map(([key]) => key) as ClientSyncCollectionStoreKey[];

export const META_STORE_KEYS = registryEntries
  .filter(([, entry]) => entry.persistence?.kind === "meta")
  .map(([key]) => key) as ClientSyncMetaStoreKey[];

/** Each persisted meta key's liveness fields and row key (`persistence.liveFields`, `persistence.rowKey`). */
export const META_LIVE_FIELDS: Record<string, { fields: readonly string[]; rowKey: string | Readonly<Record<string, string>> }> = Object.fromEntries(
  registryEntries
    .filter(([, entry]) => entry.persistence?.kind === "meta" && entry.persistence.liveFields?.length)
    .map(([key, entry]) => [key, { fields: entry.persistence!.liveFields!, rowKey: entry.persistence!.rowKey ?? "_id" }])
);

/** Each persisted collection's liveness fields (`persistence.liveFields`). */
export const COLLECTION_LIVE_FIELDS: Record<string, ReadonlySet<string>> = Object.fromEntries(
  registryEntries
    .filter(([, entry]) => entry.persistence?.kind === "collection" && entry.persistence.liveFields?.length)
    .map(([key, entry]) => [key, new Set(entry.persistence!.liveFields)])
);


// Boot-hydration apply lists, derived so a persisted key can never silently
// skip hydration (the bug class of ct-34920 and the buckets label pop-in):
// every persisted key lands in exactly one of critical / deferred / manual.
const hydratedEntries = registryEntries.filter(
  ([, entry]) => entry.persistence && entry.hydration !== "manual"
);

export const HYDRATION_CRITICAL_KEYS = hydratedEntries
  .filter(([, entry]) => (entry.hydration as { phase?: HydrationPhase } | undefined)?.phase !== "deferred")
  .map(([key]) => key);

export const HYDRATION_DEFERRED_KEYS = hydratedEntries
  .filter(([, entry]) => (entry.hydration as { phase?: HydrationPhase } | undefined)?.phase === "deferred")
  .map(([key]) => key);

export const HYDRATION_MANUAL_KEYS = registryEntries
  .filter(([, entry]) => entry.persistence && entry.hydration === "manual")
  .map(([key]) => key);

export const HYDRATION_CRITICAL_READ_KEYS = [
  ...HYDRATION_CRITICAL_KEYS,
  ...HYDRATION_MANUAL_KEYS,
];

// Native first-content-paint subset. The phone's inbox only needs the live
// session rows and the prefs that place them; the rest of CRITICAL_READ_KEYS
// (conversations twin, feed, drafts, roster, …) loads after splash hide.
export const HYDRATION_PAINT_KEYS = [
  "sessions",
  "clientState",
  "pending",
  "collapsedSections",
  "liveInboxIdList",
  "lastFocusedConversationId",
  "teamInboxIdSnapshot",
] as const;

export function hydrationMergeStrategy(key: string): HydrationMerge {
  const entry = CLIENT_SYNC_REGISTRY[key as ClientSyncStoreKey] as ClientSyncRegistryEntry | undefined;
  const hydration = entry?.hydration;
  if (hydration && hydration !== "manual" && hydration.merge) return hydration.merge;
  return "shape";
}

// ── Derived from the registry: the things a new collection used to need a
// hand-written line for in some other file. Register once; these follow.

/** Sync-time defaults per key (inboxStore spreads these under SYNC_REGISTRY). */
export const REGISTRY_SYNC_OPTS: Record<string, RegistrySyncOpts> = Object.fromEntries(
  registryEntries.flatMap(([key, entry]) => (entry.sync ? [[key, entry.sync]] : [])),
);

/** Dexie `stores()` spec for every persisted collection: `{ key: indexes }`. */
export const COLLECTION_INDEXES: Record<string, string> = Object.fromEntries(
  COLLECTION_STORE_KEYS.map((key) => [
    key,
    (CLIENT_SYNC_REGISTRY[key] as ClientSyncRegistryEntry).indexes ?? "_id",
  ]),
);

/** Collections whose rows enumerate only through useWorkspaceCollection:
 *  every collection DATA_SCOPE (clientSyncRegistry.scope.ts) classes "workspace". */
export type WorkspaceScopedStoreKey = {
  [K in ClientSyncCollectionStoreKey]: (typeof DATA_SCOPE)[K] extends "workspace" ? K : never
}[ClientSyncCollectionStoreKey];

/** Every registered feed query → the store key it feeds. */
export const REGISTERED_FEEDS: Record<string, string> = Object.fromEntries(
  registryEntries.flatMap(([key, entry]) => (entry.feeds ?? []).map((f) => [f, key])),
);

/** Convex module → the store keys whose rows its public mutations write:
 *  the modules of each key's feeds plus its declared writers. */
export const SYNCED_WRITER_MODULES: Record<string, readonly string[]> = (() => {
  const out: Record<string, string[]> = {};
  for (const [key, entry] of registryEntries) {
    const mods = new Set([...(entry.feeds ?? []).map((f) => f.split(".").slice(0, -1).join(".")), ...(entry.writtenBy ?? [])]);
    for (const mod of mods) (out[mod] ??= []).push(key);
  }
  return out;
})();

/** Every key that is a collection in memory: persisted as a collection table,
 *  OR synced as one (`sync` with the default "collection" kind) without
 *  persistence — a transient collection still needs its `{}` at boot. */
export type RegisteredCollectionKey = {
  [K in ClientSyncStoreKey]: (typeof CLIENT_SYNC_REGISTRY)[K] extends { readonly persistence: { readonly kind: "collection" } }
    ? K
    : (typeof CLIENT_SYNC_REGISTRY)[K] extends { readonly sync: { readonly kind: "singleton" | "list" | "scalar" } }
      ? never
      : (typeof CLIENT_SYNC_REGISTRY)[K] extends { readonly sync: object }
        ? K
        : never
}[ClientSyncStoreKey];

export const REGISTERED_COLLECTION_KEYS = registryEntries
  .filter(([, entry]) =>
    entry.persistence?.kind === "collection" ||
    (entry.sync && (entry.sync.kind ?? "collection") === "collection" && !entry.persistence))
  .map(([key]) => key) as RegisteredCollectionKey[];

/**
 * The in-memory floor for every registered collection: an empty Record. Spread
 * at the base of the store config so a registered collection can never be
 * `undefined` at boot (Object.values(undefined) was the crash class).
 */
export function collectionInitialState(): Record<RegisteredCollectionKey, Record<string, any>> {
  return Object.fromEntries(REGISTERED_COLLECTION_KEYS.map((key) => [key, {}])) as any;
}

/** Typed slots for every registered collection, mixed into InboxStoreState so
 *  a registration alone gives `s.<key>` a type. Narrow it further on the
 *  interface when a collection has a real row type. */
export type RegisteredCollectionSlots = {
  [K in RegisteredCollectionKey]: Record<string, any>;
};

export const DISPATCH_TABLE_MAP: Record<string, { table: string; kind: DispatchTableKind; fields?: readonly string[] }> = Object.fromEntries(
  registryEntries.flatMap(([key, entry]) =>
    entry.dispatchTable ? [[key, entry.dispatchTable]] : []
  )
);

export const DISPATCH_FIELD_TABLE_MAP: Record<string, { table: string }> = Object.fromEntries(
  registryEntries.flatMap(([key, entry]) =>
    entry.dispatchFieldTable ? [[key, { table: entry.dispatchFieldTable }]] : []
  )
);

export function isPersistedClientStoreKey(key: string): boolean {
  const entry = CLIENT_SYNC_REGISTRY[key as ClientSyncStoreKey] as ClientSyncRegistryEntry | undefined;
  return !!entry?.persistence;
}

export function isProtectedSyncCollection(key: string): boolean {
  const entry = CLIENT_SYNC_REGISTRY[key as ClientSyncStoreKey] as ClientSyncRegistryEntry | undefined;
  return !!entry?.localFirst;
}

/** Whether an action() write to this field holds a pending field lock: the
 *  rule generateAutoPending applies (a localFirst collection, minus its
 *  unprotectedFields). A lock anywhere else is one no action asked for, and
 *  nothing retires it: no acknowledgement covers it, and it re-asserts its
 *  value over every server push until the server happens to echo it exactly. */
export function actionLocksField(key: string, field: string): boolean {
  const entry = CLIENT_SYNC_REGISTRY[key as ClientSyncStoreKey] as ClientSyncRegistryEntry | undefined;
  return !!entry?.localFirst && !entry.unprotectedFields?.includes(field);
}

export function collectionRowValidator(key: string): ((row: any) => boolean) | undefined {
  const entry = CLIENT_SYNC_REGISTRY[key as ClientSyncStoreKey] as ClientSyncRegistryEntry | undefined;
  return entry?.validRow;
}

export function collectionRowListed(key: string): ((row: any) => boolean) | undefined {
  const entry = CLIENT_SYNC_REGISTRY[key as ClientSyncStoreKey] as ClientSyncRegistryEntry | undefined;
  return entry?.listed;
}

export function collectionRowHydrator(key: string): ClientSyncRegistryEntry["hydrateRow"] {
  const entry = CLIENT_SYNC_REGISTRY[key as ClientSyncStoreKey] as ClientSyncRegistryEntry | undefined;
  return entry?.hydrateRow;
}

// ── Cross-window replication classification (docs/architecture/sync-host.md).
//
// "shared" keys are the slice the sync host broadcasts to follower windows and
// followers offer their optimistic writes back from. "local" keys never cross
// the wire: per-window optimism bookkeeping (`pending` above all), per-window
// paging state, and UI arrangement whose live cross-window sync would CHANGE
// semantics (tabs, activeTabId, sidePanelSessionId keep today's behavior:
// shared on disk at boot, live-synced only through the server echo).
//
// Every registry key MUST be classified — the Record type makes an
// unclassified new key a compile error, so the choice is always conscious.
export const REPLICATION_CLASSIFICATION: Record<ClientSyncStoreKey, "shared" | "local"> = {
  repoBrowse: "local",
  repoBrowseAccess: "local",
  settingsData: "shared",
  sessions: "shared",
  conversations: "shared",
  tasks: "shared",
  taskComments: "shared",
  capabilityBindings: "shared",
  capabilityState: "shared",
  teamKitItems: "shared",
  harnessChanges: "shared",
  docs: "shared",
  docDetails: "shared",
  sessionDecisions: "shared",
  decisionStacks: "shared",
  sessionGoals: "shared",
  sessionOwners: "shared",
  composerSuggestions: "shared",
  handledDecisions: "shared",
  decisionDetails: "shared",
  planDetails: "shared",
  orgTemplateInstances: "shared",
  orgWaiting: "shared",
  decisionThreads: "shared",
  decisionComments: "shared",
  sideAnswers: "shared",
  sessionRecaps: "shared",
  taskEvidence: "shared",
  prGuides: "shared",
  projectExpectations: "shared",
  projectOutputs: "shared",
  expectationsOverview: "shared",
  trialCards: "shared",
  trialProjects: "shared",
  trialRuns: "shared",
  trialSpend: "shared",
  lineStages: "shared",
  lineDispatch: "shared",
  lineReviews: "shared",
  shipTargets: "shared",
  savedViews: "shared",
  mods: "shared",
  modObjects: "shared",
  modState: "shared",
  plans: "shared",
  projects: "shared",
  initiatives: "shared",
  envStandings: "shared",
  initiativeUpdates: "shared",
  buckets: "shared",
  bucketAssignments: "shared",
  comments: "shared",
  chatChannels: "shared",
  chatMessages: "shared",
  chatReactions: "shared",
  chatReads: "shared",
  chatSlackLinks: "shared",
  chatSlackPeople: "shared",
  chatAuthors: "shared",
  // The viewer's read marks are the same in every window of theirs, and the
  // ack that clears a card must clear it everywhere at once.
  sessionReads: "shared",
  sessionNotify: "shared",
  chatRail: "shared",
  threadInbox: "shared",
  pageThreads: "shared",
  agentTasks: "shared",
  foreignTriggers: "shared",
  projectTeammateSources: "shared",
  agentTaskRuns: "shared",
  issueSyncSources: "shared",
  mcpServers: "shared", mcpServerTools: "shared",
  agentDefinitions: "shared",
  agentChains: "shared",
  secrets: "shared",
  secretHistory: "shared",
  vaultGroups: "shared",
  workflows: "shared",
  runGraphs: "shared",
  workflowRuns: "shared",
  weeklyCards: "shared",
  priorities: "shared",
  priorityRanks: "shared",
  priorityDetails: "local",
  signals: "shared",
  lineLabels: "shared",
  stationInputs: "shared",
  lineOccurrences: "shared",
  lineDeploys: "shared",
  deployTargets: "shared",
  deployProductions: "shared",
  pipelines: "shared",
  repoIcons: "shared",
  checkouts: "shared",
  teamDeploys: "shared",
  deployReach: "local",
  commitCi: "local",
  deployDetails: "local",
  deployLines: "local",
  shippingRuns: "shared",
  shippingShippers: "shared",
  liveFlows: "shared",
  sessionFlows: "shared",
  flowMaps: "shared",
  repoFlows: "shared",
  lineTimeline: "shared",
  sessionIndex: "shared",
  lineCards: "shared",
  lineTries: "shared",
  lineGraphVersions: "shared",
  lineGraphEditability: "shared",
  opsSources: "shared",
  // Live artifacts are fed per view (each window that opens one subscribes
  // itself), so no window takes another's copy: a host that never opened the
  // doc would broadcast stale rows over a follower's fresh ones.
  liveElements: "local",
  liveHeads: "local",
  livePresence: "local",
  liveVersions: "local",
  dataResults: "local",
  dataSources: "local",
  opsGroups: "shared",
  opsSamples: "shared",
  opsEvents: "shared",
  opsReplays: "shared",
  opsReplayTimelines: "shared",
  opsReplayTallies: "shared",
  opsWatches: "shared",
  opsWatchSeries: "shared",
  opsApps: "shared",
  opsAppCalls: "shared",
  opsCiRuns: "shared",
  artifacts: "shared",
  pageEmbeds: "shared",
  conversationPages: "shared",
  anchorSpaces: "shared",
  anchors: "shared",
  sessionThreads: "shared",
  wallet: "shared",
  myVoiceprint: "shared",
  myPhone: "shared",
  orgTree: "shared",
  viewerRoles: "shared",
  orgHealth: "shared",
  orgProposals: "shared",
  orgProposalChanges: "shared",
  orgLog: "shared",
  orgLogRows: "shared",
  orgPersonDetails: "shared",
  commits: "shared",
  pullRequests: "shared",
  pullRequestDetails: "local",
  pullRequestSessions: "shared",
  codeComments: "shared",
  quoteDrafts: "shared",
  projectUpdates: "shared",
  userRepoIcons: "shared",
  externalEvents: "shared",
  changeStories: "shared",
  changeEditions: "shared",
  changeLive: "shared",
  teamPrompts: "shared",
  changeWorks: "shared",
  changeStorySessions: "shared",
  managedSessions: "shared",
  machineResources: "shared",
  workQueuePlaces: "shared",
  // Fed per view by the /resources window.
  workQueue: "local",
  migrationCandidates: "shared",
  migrationBatches: "shared",
  moveRehearsals: "shared",
  sessionCommands: "local",
  sessionMetricsAggregate: "shared",
  pendingPermissions: "shared",
  permissionRules: "shared",
  guestSuggestions: "shared",
  pendingMessageStatus: "shared",
  messageFeed: "shared",
  mySends: "shared",
  mySendSearch: "local",
  mySendText: "local",
  // Fed per view by the window showing the conversation.
  replyStreams: "local",
  // Fed per view by the window showing the card.
  decisionHandoffParties: "local",
  priorityTakers: "local",
  machineRoster: "shared",
  accountPool: "shared",
  teamMachines: "shared",
  notifications: "shared",
  // Fed in every window by useCallSync (calls are window effects, not host
  // feeders), like the liveRooms roster it is split from.
  callRooms: "local",
  callConfig: "local",
  callStagePins: "local",
  // Fed by the host (HostFeeders), like notifications.
  browserTabs: "shared",
  roomKnocks: "local",
  guestsWaiting: "local",
  guestLinks: "local",
  // Per-view, like guestLinks: fed by the window showing the call.
  callRecordings: "local",
  callRecordingCalls: "local",
  callFrameShares: "local",
  callList: "shared",
  meetingBots: "shared",
  // Per-view: fed by the Settings page that shows it.
  mcpConnections: "local",
  meetingCalendarEvents: "shared",
  meetingBotSettings: "shared",
  callDetails: "shared",
  clientState: "shared",
  liveInboxIdList: "shared",
  teamInboxIdSnapshot: "shared",
  _lastViewedAt: "shared",
  _seenUpToAt: "shared",
  _seenMessageCount: "shared",
  teams: "shared",
  teamMembers: "shared",
  syncMeta: "shared",
  docProjectPaths: "shared",
  favorites: "shared",
  bookmarks: "shared",
  currentUser: "shared",
  userSkills: "shared",
  // Local: this window's own story, never another window's business.
  pending: "local",
  drafts: "local",
  queuedMessages: "local",
  reviewComments: "local",
  pendingMessages: "local",
  blockedReviveRequestedAt: "local",
  lastFocusedConversationId: "local",
  recentVisits: "local",
  recentProjects: "local",
  recentProjectsByDevice: "local",
  collapsedSections: "local",
  feedConversations: "local",
  feedHasMore: "local",
  feedCursors: "local",
  tabs: "local",
  activeTabId: "local",
  sidePanelSessionId: "local",
};

/** Collections whose rows enumerate only through useWorkspaceCollection. */
export const WORKSPACE_SCOPED_KEYS = registryEntries
  .filter(([key, entry]) => DATA_SCOPE[key] === "workspace" && entry.persistence?.kind === "collection")
  .map(([key]) => key) as WorkspaceScopedStoreKey[];

// Ephemeral store slots — never persisted, so never registry keys — that must
// still agree across windows. The liveness payload's projection slot: its
// stamps, epoch and receipt clock gate every window's placement (the
// overlay-coverage rule, sync-convergence), and only the host subscribes to
// the overlay. A follower without the slot buckets every row by the
// client-only sweep and disagrees with its host on the rows the payload
// vouches for (found by the multi-window simulation, 2026-09-02).
export const REPLICATED_EPHEMERAL_KEYS = ["sessionsProjection"] as const;

/** The slice the sync host replicates to follower windows. */
export const REPLICATED_STORE_KEYS: readonly string[] = [
  ...(Object.keys(REPLICATION_CLASSIFICATION) as ClientSyncStoreKey[])
    .filter((key) => REPLICATION_CLASSIFICATION[key] === "shared"),
  ...REPLICATED_EPHEMERAL_KEYS,
];

const isShared = (key: string) => REPLICATION_CLASSIFICATION[key as ClientSyncStoreKey] === "shared";
const REPLICATED_TABLE_SET = new Set<string>(REGISTERED_COLLECTION_KEYS.filter(isShared));

// A row map ships per row: only the rows a write touched cross the channel.
// That covers the registered collections and the keys whose rows dispatch per
// row but persist as one meta blob (conversations). Classed as a whole value,
// conversations sent every row (8 MB at 2k sessions) to every follower on
// each write, and each follower re-applied it all: minutes of pegged
// renderers after every launch.
const REPLICATED_COLLECTION_SET = new Set<string>([
  ...REPLICATED_TABLE_SET,
  ...registryEntries.filter(([key, entry]) => entry.dispatchTable?.kind === "collection" && isShared(key)).map(([key]) => key),
]);

/** Whether a replicated key holds an id-keyed row map (vs a whole value). */
export function isReplicatedCollectionKey(key: string): boolean {
  return REPLICATED_COLLECTION_SET.has(key);
}

/**
 * Whether a follower's own write to `key` reaches the host as row fields,
 * which the host holds under locks until the server echoes them. Only
 * registered collections: a meta-blob row map's echo arrives only in windows
 * mounting that row's feed, so a lock the host mirrored there could outlive
 * its settle window. Those writes ship as the whole value.
 */
export function isMutRowKey(key: string): boolean {
  return REPLICATED_TABLE_SET.has(key);
}
