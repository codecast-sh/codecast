import { createContext, useContext, useEffect, useMemo } from "react";
import { useQueryNoThrow } from "../hooks/useQueryNoThrow";
import { useRepoObject } from "../hooks/useRepoObject";
import { api as _api } from "@codecast/convex/convex/_generated/api";
import { entityRoute, personRefOf, isConvexId, entityTypeFromId, entityReferenceLabel, entityShortLabel, parseRepoObjectId, parseCallRef, callRefId, callRefLabelSuffix, parseProposalChangeRef, proposalChangeRefId, proposalChangeLabelSuffix, parseReplayRef, replayRefLabelSuffix, flowSlugOf, type EntityType } from "./entityLinks";
import { replayTitle } from "../components/ops/opsModel";
import { deployTitle } from "./line/deployWords";
import { repoObjectRefOf, repoObjectTitle } from "./repoObjects";
import { findEntityInStore, entityTypeInStore, resolveAssigneeInfo } from "./liveEntities";
import { useInboxStore } from "../store/inboxStore";
import { useSyncOrgProposal } from "../hooks/useSyncOrgProposals";
import { useCallPlaces } from "../hooks/useSyncCalls";
import { callTitle } from "./calls/roomLabels";
import { useNamedFlow } from "../hooks/useFlowObject";
import { usePriorityDetail, useSyncPriorityDetail } from "../hooks/usePriorityDetail";
import { teamMembersOf } from "./activeTeam";
const api = _api as any;


// The shared vocabulary of inline object references: status and type maps,
// the small display atoms (avatars, summaries, relative time), and the
// resolution hook that turns a raw id into a live entity. EntityIdPill (the
// inline pill + hover card) and EntityObjectCard (the shared-object preview
// card) both build on exactly these, so an object reads the same wherever it
// appears.

// Task status glyph/color/label come from the canonical TASK_STATUS vocabulary
// (TaskStatusBadge, via `taskVisual`). The maps below cover PLAN statuses only.
export const STATUS_COLOR: Record<string, string> = {
  draft: "text-gray-400",
  done: "text-sol-green",
  dropped: "text-gray-500",
  active: "text-sol-green",
  paused: "text-sol-yellow",
  abandoned: "text-gray-500",
};


export const STATUS_LABEL: Record<string, string> = {
  draft: "Draft",
  done: "Done",
  dropped: "Dropped",
  active: "Active",
  paused: "Paused",
  abandoned: "Abandoned",
};


export const TYPE_LABEL: Record<EntityType, string> = {
  task: "Task",
  plan: "Plan",
  session: "Session",
  doc: "Doc",
  project: "Project",
  initiative: "Goal",
  proposal: "Proposal",
  trigger: "Trigger",
  decision: "Decision",
  pr: "Pull request",
  commit: "Commit",
  call: "Call",
  source: "Source",
  replay: "Replay",
  issue: "Issue",
  metric: "Metric",
  deploy: "Deploy",
  role: "Role",
  person: "Person",
  secret: "Secret",
  flow: "Flow",
  priority: "Priority",
};


/**
 * Pick the right `webGet` argument for an id: a full Convex id resolves by
 * `{ id }`, a short id by `{ short_id }`. Sessions store a 7-char short id, so
 * we trim to that when the id is short. doc/project only ever carry Convex ids.
 */
export function entityQueryArgs(
  type: EntityType,
  id: string,
): { short_id?: string; id?: string; repository?: string; number?: number; sha?: string } {
  // Only a genuine 32-char Convex id may be resolved by `{ id }` (db.get). A
  // longer-than-short-id but non-Convex string (e.g. a garbled /plans/<id> URL)
  // would otherwise be sent to db.get and throw "Invalid ID length"; routing it
  // through the by_short_id index instead just resolves to null.
  if (isConvexId(id)) return { id };
  if (type === "session") return { short_id: id.slice(0, 7).toLowerCase() };
  if (type === "task" || type === "plan" || type === "trigger") return { short_id: id.toLowerCase() };
  if (type === "pr" || type === "commit") {
    // `owner/repo#482` → { repository, number }; `owner/repo@sha` → { repository, sha }.
    const ref = parseRepoObjectId(id);
    if (ref?.type === "pr") return { repository: ref.repository, number: ref.number };
    if (ref?.type === "commit") return { repository: ref.repository, sha: ref.sha };
  }
  return { id };
}


// Creator and assignee for task reference surfaces. Both are always reported
// when the row carries them — a card that hides the creator because it is the
// viewer, or the assignee because they created the task, reads as "nobody"
// to everyone else who opens it. Names resolve through the same roster helper
// the task page uses; read non-reactively — these cards mount fresh, so a
// subscription would only add churn.
export function taskPeople(task: any) {
  const s = useInboxStore.getState() as any;
  const me = s.currentUser;
  const members = teamMembersOf(s);
  const creatorId = task.user_id?.toString?.();
  const creator = creatorId ? resolveAssigneeInfo(creatorId, task.creator, members, me) : null;
  const assigneeId = task.assignee?.toString?.();
  const assignee = assigneeId ? resolveAssigneeInfo(assigneeId, task.assignee_info, members, me) : null;
  // One person filed the task for themselves: surfaces name them once.
  const samePerson = !!creatorId && creatorId === assigneeId;
  return { creator, assignee, samePerson };
}

// The project a task is filed under, from the local store (same non-reactive
// read as taskPeople). Null when the task is unfiled or the row is not cached.
export function taskProject(task: any): { _id: string; title: string } | null {
  const id = task.project_id?.toString?.();
  if (!id) return null;
  const row = (useInboxStore.getState() as any).projects?.[id];
  return row?.title ? { _id: id, title: row.title } : null;
}


export function abbrevModel(model?: string | null): string | null {
  if (!model) return null;
  if (model.includes("fable")) return "Fable";
  if (model.includes("opus")) return "Opus";
  if (model.includes("sonnet")) return "Sonnet";
  if (model.includes("haiku")) return "Haiku";
  return null;
}


export function relativeTime(ts?: number | null): string | null {
  if (!ts) return null;
  const diff = Date.now() - ts;
  const mins = Math.floor(diff / 60000);
  const hours = Math.floor(mins / 60);
  const days = Math.floor(hours / 24);
  if (days > 0) return `${days}d ago`;
  if (hours > 0) return `${hours}h ago`;
  if (mins > 5) return `${mins}m ago`;
  return "just now";
}


export type EntityResolution = {
  /** The id with any `doc:` prefix stripped — what queries and routes take. */
  rawId: string;
  /** Resolved type, or null while resolveIdType is in flight / for non-entities. */
  type: EntityType | null;
  /** The live row: server answer when it has landed, local store seed before. */
  entity: any;
  /** True once the server has answered (entity may still be null = no access). */
  served: boolean;
  status: string | undefined;
  /** What the reference is CALLED — title, else short id, else type name. */
  label: string;
  /** The same name unclipped, for surfaces with the room for it (a reveal
   *  band's strip, a hover title). */
  fullLabel: string;
  /** The object's short NAME, for a compact (repeat) mention. */
  shortLabel: string;
  /** In-app route for the object (falls back to the raw id pre-resolution). */
  href: string;
  /** The change a proposal reference points at (`op-55#3` is 3); absent for a
   *  whole proposal and for every other type. The row is still the proposal's. */
  changeSeq?: number;
};


/** A fixed answer for a reference: what the resolver returns in place of a query. */
export type EntityFixture = { type: EntityType; entity: any };

/**
 * Fixture answers for every reference below, keyed by the id as written. When
 * set, the resolver issues no query and reads nothing from the store: a
 * listed id resolves to its fixture and any other id to "no access". The
 * homepage hero sets it so its pills never show a signed-in visitor's rows.
 */
export const EntityFixtureContext = createContext<Record<string, EntityFixture> | null>(null);

/**
 * The shared conversation a reference is drawn in, for a viewer who reads it
 * through its share link. A session reference resolves through it, so the
 * workers that conversation spawned and its owner also shared get their name
 * and open through their own link (conversations.webGet, isSharedChildOf).
 * Null for owner and team viewers, who resolve every session directly.
 */
export const ReferenceScopeContext = createContext<{ conversationId: string; shareToken?: string } | null>(null);

/** Where a session the viewer reads through a share link opens: its page, presenting the link. */
export function sharedSessionHref(entity: { _id?: unknown; share_token?: string | null } | null | undefined): string | null {
  return entity?._id && entity.share_token ? `/conversation/${String(entity._id)}?share=${encodeURIComponent(entity.share_token)}` : null;
}

/**
 * One id in, one live entity out — the resolution every reference surface
 * shares. Local-first: seeds synchronously from the store (non-reactive read;
 * the live webGet subscription is what keeps the row fresh), so a reference to
 * a row this client already holds paints its title on the first frame.
 */
export function useEntityResolution(rawRef: string, typeProp?: EntityType): EntityResolution {
  // `id` keeps its original case (Convex ids are case-sensitive); short-id and
  // prefix matching lowercase internally.
  const trimmed = rawRef.trim();
  // A `doc:<convexId>` reference carries its type in the string itself.
  const isDocRef = !typeProp && /^doc:/i.test(trimmed);
  const rawId = isDocRef ? trimmed.slice(4) : trimmed;
  const fixtures = useContext(EntityFixtureContext);
  const fixture = fixtures ? fixtures[trimmed] ?? fixtures[rawId] ?? null : undefined;
  // Under fixtures every query below is skipped by clearing `live`.
  const live = !fixtures;
  const looksConvex = live && isConvexId(rawId);
  // A full Convex id carries no type prefix (and can even start with "jx", so
  // prefix sniffing misclassifies it) — resolve its table server-side instead.
  // Prefix detection is for short ids only.
  // No-throw: this resolver gates every other query, and a reference must
  // degrade to plain text — not crash the view — when the backend doesn't have
  // the function yet (client/deploy skew).
  // A row the store already holds names its type on the first frame.
  const storeType = useMemo(
    () => (!typeProp && !isDocRef && looksConvex ? entityTypeInStore(useInboxStore.getState(), rawId) : undefined),
    [typeProp, isDocRef, looksConvex, rawId],
  );
  const { data: resolvedType } = useQueryNoThrow(api.entities.resolveIdType, !typeProp && !isDocRef && looksConvex && !storeType ? { id: rawId } : "skip");
  const type: EntityType | null =
    fixture?.type ?? typeProp ?? (isDocRef ? "doc" : looksConvex ? storeType ?? resolvedType ?? null : entityTypeFromId(rawId));
  const isTask = type === "task";
  const isPlan = type === "plan";
  const isSession = type === "session";
  const isTrigger = type === "trigger";
  const isRepoObject = type === "pr" || type === "commit";

  const queryArgs = live && type ? entityQueryArgs(type, rawId) : null;
  const task = useQueryNoThrow(api.tasks.webGet, isTask && queryArgs ? queryArgs : "skip").data;
  const plan = useQueryNoThrow(api.plans.webGet, isPlan && queryArgs ? queryArgs : "skip").data;
  const scope = useContext(ReferenceScopeContext);
  const sessionArgs = isSession && queryArgs
    ? scope ? { ...queryArgs, in_conversation: scope.conversationId, ...(scope.shareToken ? { share_token: scope.shareToken } : {}) } : queryArgs
    : null;
  const session = useQueryNoThrow(api.conversations.webGet, sessionArgs ?? "skip").data;
  // A session's name, once the server has said it, is kept in the store, so
  // the next mount of a reference to it (a message card's sender, a pill)
  // seeds its title on the first frame instead of reading as a raw id until
  // webGet answers again. Only the naming fields go in: the row is the
  // conversations meta the store already keeps per session, and syncRecord
  // writes nothing when they already match.
  const servedSessionId = session?._id ? String(session._id) : null;
  const servedSessionTitle = session?.title;
  const servedSessionShortTitle = session?.short_title;
  const servedSessionShortId = session?.short_id;
  useEffect(() => {
    if (!servedSessionId || !servedSessionTitle) return;
    useInboxStore.getState().syncRecord("conversations", servedSessionId, {
      _id: servedSessionId,
      title: servedSessionTitle,
      ...(servedSessionShortId ? { short_id: servedSessionShortId } : {}),
      ...(servedSessionShortTitle ? { short_title: servedSessionShortTitle } : {}),
    });
  }, [servedSessionId, servedSessionTitle, servedSessionShortTitle, servedSessionShortId]);
  // No-throw: agentTasks.webGet is newer than some deployed clients, and a
  // conversation must not crash on a trigger reference just because the backend
  // hasn't caught up — the reference degrades to its short id, then fills in.
  const { data: trigger } = useQueryNoThrow(api.agentTasks.webGet, isTrigger && queryArgs ? queryArgs : "skip");
  // docs/projects are only ever addressed by a full Convex id.
  const doc = useQueryNoThrow(api.docs.webGet, type === "doc" && looksConvex ? { id: rawId } : "skip").data;
  const project = useQueryNoThrow(api.projects.webGet, type === "project" && looksConvex ? { id: rawId } : "skip").data;
  // An initiative is named by `in-N` or a Convex id; the store's snapshot
  // usually seeds it below, and this keeps the label live. No-throw for the
  // same client and deploy skew reason as triggers.
  const { data: initiative } = useQueryNoThrow(api.initiatives.webGet, live && type === "initiative" ? { ref: rawId } : "skip");
  // A staffing proposal (`op-N`) is store-fed: the feeder syncs
  // orgProposals.get into the orgProposals and orgProposalChanges collections
  // and the row is read back from the store, so the card's verdicts (store
  // actions) paint on the same row the reference resolves to. One change of
  // a proposal (`op-55#3`) is fed, read and named as its proposal: the number
  // only says which change the reader is pointed at, so it is split off
  // before the feeder (the server knows no proposal called `op-55#3`).
  const changeRef = type === "proposal" ? parseProposalChangeRef(rawId) : null;
  const proposalFeed = useSyncOrgProposal(live && type === "proposal" ? changeRef?.proposal ?? rawId : null);
  const proposalRow = useInboxStore((s) => (live && type === "proposal" ? findEntityInStore(s, "proposal", rawId) : undefined));
  const proposal = type === "proposal" ? (proposalFeed.ready ? proposalRow ?? null : undefined) : undefined;
  // A decision (`sd-N` or Convex id) seeds from the viewer's queue in the
  // store; the query keeps it live and covers rows the queue has dropped.
  const { data: decision } = useQueryNoThrow(api.sessionDecisions.get, live && type === "decision" ? { decision_id: rawId } : "skip");
  // A pull request or commit reference resolves by repository and number/sha,
  // or by Convex id. No-throw for the same client/deploy-skew reason as
  // triggers: a `owner/repo#482` in prose must read as text, not crash.
  const repoObjectArgs = isRepoObject && queryArgs && (queryArgs.id || queryArgs.repository) ? queryArgs : null;
  const repoObject = useRepoObject(live && isRepoObject ? type : null, rawId, repoObjectArgs);
  // A call (`cl-42`), a stretch of it (`cl-42:15-25`) or a moment of it
  // (`cl-42@12:34`): one query answers all three, the turns riding along only
  // when the reference names some, and the line said then when it names a
  // moment (the frame card's caption).
  const callRef = type === "call" ? parseCallRef(rawId) : null;
  const { data: call } = useQueryNoThrow(
    api.transcripts.webGetCallRef,
    live && callRef ? { ref: callRef.call, ...(callRef.turns ?? {}), ...(callRef.at_ms != null ? { at_ms: callRef.at_ms } : {}) } : "skip",
  );
  // A product source (`src-N`) seeds from the Ops sources in the store; the
  // query keeps it live and covers a source the viewer never opened Ops for.
  const { data: source } = useQueryNoThrow(api.ingest.webGetSource, live && type === "source" ? { ref: rawId } : "skip");
  // A product recording (`rp-N`), or a moment or stretch of it (`rp-N@1:23`):
  // the replay is the row; the time only says where it opens. Seeded from the
  // Ops replays in the store, kept live by the query.
  const replayRef = type === "replay" ? parseReplayRef(rawId) : null;
  const { data: replay } = useQueryNoThrow(api.replays.webGetReplay, live && type === "replay" ? { ref: replayRef?.replay ?? rawId } : "skip");
  // An Ops issue (`eg-N`) and a metric watch (`mw-N`) seed from the Ops
  // collections in the store; the queries keep them live (a metric card's
  // chart moves as its watch reads) and cover ones the viewer never opened Ops for.
  const { data: issue } = useQueryNoThrow(api.ingest.webGetGroup, live && type === "issue" ? { ref: rawId } : "skip");
  const { data: metric } = useQueryNoThrow(api.metrics.webGetWatch, live && type === "metric" ? { ref: rawId } : "skip");
  // A deploy (`dp-N`, or the url of the Actions run carrying it) seeds from the deploys in the store; the query covers
  // one the viewer's line and Deploys page never fed.
  const { data: deploy } = useQueryNoThrow(api.deploys.get, live && type === "deploy" ? { ref: rawId } : "skip");
  // A flow (`flow:change`) is the pool's flow of that slug, shipped or the team's, else the viewer's own of that name.
  const { flow: namedFlow } = useNamedFlow(live && type === "flow" ? flowSlugOf(rawId) : null);
  const flow = useMemo(() => (namedFlow ? { ...namedFlow, _id: namedFlow.workflowId ?? rawId, short_id: `flow:${namedFlow.slug}`, title: namedFlow.label } : namedFlow), [namedFlow, rawId]);
  // A priority (`pri-N`) is store-fed like a proposal: the feeder syncs
  // priorities.show into priorityDetails and the reader lays it over the
  // workspace list's row (lib/priorityDetail), so the pill, its card and the
  // page paint the same row. One `show` refuses reads as no access, whatever
  // the store held.
  const priorityFeed = useSyncPriorityDetail(live && type === "priority" ? rawId : null);
  const priorityRow = usePriorityDetail(live && type === "priority" ? rawId : null);
  const priorityRefused = type === "priority" && priorityFeed.refused;
  const priority = type === "priority" ? (priorityRefused ? null : priorityFeed.ready ? priorityRow ?? null : undefined) : undefined;
  // A role (`or-N`) seeds from the org tree in the store, which every
  // workspace screen feeds. The role card answers only for a role the tree
  // does not hold (another workspace's, or a page that never fed the tree):
  // a pill on every line must not open a query apiece.
  const roleInTree = useMemo(
    () => (live && type === "role" ? findEntityInStore(useInboxStore.getState(), "role", rawId) : undefined),
    [live, type, rawId],
  );
  const { data: roleCard } = useQueryNoThrow(api.org.roleCard, live && type === "role" && !roleInTree ? { role_id: rawId } : "skip");
  const served = fixtures ? fixture?.entity ?? null : type === "role" ? roleCard : isTask ? task : isPlan ? plan : isSession ? session : isTrigger ? trigger : type === "doc" ? doc : type === "project" ? project : type === "initiative" ? initiative : type === "proposal" ? proposal : type === "decision" ? decision : type === "call" ? call : type === "source" ? source : type === "replay" ? replay : type === "issue" ? issue : type === "metric" ? metric : type === "deploy" ? deploy : type === "flow" ? flow : type === "priority" ? priority : undefined;

  // Local-first: the client usually already holds this row, so paint the title
  // on the FIRST frame instead of flashing the raw id until the query answers.
  // Read once and non-reactively (getState, not a subscription) — a reference
  // must not re-render on the churn of a collection with thousands of rows; the
  // live query above is what keeps the label fresh.
  const seed = useMemo(
    () => (live && type ? findEntityInStore(useInboxStore.getState(), type, replayRef?.replay ?? rawId) : undefined),
    [live, type, rawId, replayRef?.replay],
  );
  const entity: any = fixtures ? served : isRepoObject ? repoObject.entity ?? seed : priorityRefused ? null : served ?? seed;
  // An untitled call is named by where it happened ("Huddle in <session>"),
  // by the same rule the Calls list and its page use (callTitle).
  const callRow = type === "call" && entity?.room_key ? entity : null;
  const callRows = useMemo(() => (callRow ? [callRow] : []), [callRow]);
  const callPlaces = useCallPlaces(callRows);
  const callName = useInboxStore((s) =>
    callRow ? callTitle({ ...callRow, place: callPlaces[String(callRow._id)] }, s as any) : undefined,
  );

  // One label rule for every type, shared with mobile: the reference reads as
  // the object's NAME, and the id moves to the detail surfaces. A trigger
  // prefers its display_title — the generated short name, not the whole
  // prompt's first line.
  const resolvedTitle: string | undefined =
    (isTrigger ? entity?.display_title : undefined) || (type === "decision" ? entity?.question : undefined) || callName || (type === "replay" ? replayTitle(entity) : undefined) || (type === "deploy" && entity ? deployTitle(entity) : undefined) || (isRepoObject && type ? repoObjectTitle(type, entity) : undefined) || entity?.title || entity?.display_title || entity?.name;
  const labelArgs = {
    title: resolvedTitle,
    shortId: entity?.short_id,
    rawId,
    typeLabel: type ? TYPE_LABEL[type] : null,
  };
  // A stretch of a call reads as the call plus the transcript lines it names,
  // a moment of it as the call plus the time on the player. One change of a
  // proposal reads inline as its number alone ("#3") under the proposal's
  // glyph: a reply names several changes of one proposal in a sentence, and
  // the title on each would turn it into a wall. The whole title stays on
  // `fullLabel` (the link's tooltip, the reveal band's strip) and in the hover
  // card. Until the row is in hand the reference reads as written, which
  // already carries the number.
  const partSuffix = callRefLabelSuffix(callRef) + (entity ? replayRefLabelSuffix(replayRef) : "") + proposalChangeLabelSuffix(entity ? changeRef : null);
  const changeOnly = entity && changeRef ? partSuffix.trim() : null;
  const label = changeOnly ?? entityReferenceLabel(labelArgs) + partSuffix;
  const fullLabel = resolvedTitle?.trim() ? resolvedTitle.trim() + partSuffix : label;
  // Sessions carry a generated short name (title generation writes
  // `short_title`); a deploy's is its target, the sha left to its first
  // mention; everything else derives one from its title.
  const shortLabel = changeOnly ?? (type === "deploy" && entity?.target ? entity.target : entityShortLabel({ ...labelArgs, shortTitle: entity?.short_title }) + partSuffix);

  // Route that opens this entity. Prefer the resolved Convex id; fall back to
  // the raw id so the link still works in the brief window before the query
  // resolves.
  // A repository object routes by its repository and number/sha, never by
  // Convex id (no such page), so the resolved row supplies the reference when
  // the raw id was a Convex id. The commit page matches the sha exactly, so
  // the route carries the full one.
  // An initiative's page is addressed by its `in-N`, a proposal's by its
  // `op-N`, a decision's by its `sd-N` and a source's by its `src-N`: the
  // form a person reads. One change
  // of a proposal keeps its number, so the page opens with it in focus.
  // A project and a role open by their `pj-…` and `or-N` too, and a person
  // by handle (personRefOf), so one object never opens as two tabs.
  const routeId = isRepoObject && type ? repoObjectRefOf(type, entity, 40) ?? rawId : callRef ? callRefId(entity?._id ?? callRef.call, callRef.turns, callRef.at_ms) : changeRef ? proposalChangeRefId(entity?.short_id ?? changeRef.proposal, changeRef.seq) : replayRef ? rawId.toLowerCase() : type === "person" ? (entity?._id ? personRefOf(entity) : rawId) : ((type === "initiative" || type === "project" || type === "role" || type === "proposal" || type === "decision" || type === "source" || type === "replay" || type === "issue" || type === "metric" || type === "deploy" || type === "flow" || type === "priority") && entity?.short_id) || (entity?._id ?? rawId);
  const href = (isSession ? sharedSessionHref(entity) : null) ?? entityRoute(type ?? "session", routeId) ?? "#";

  return { rawId, type, entity, served: fixtures ? true : isRepoObject ? repoObject.ready : served !== undefined, status: entity?.status, label, fullLabel, shortLabel, href, changeSeq: changeRef?.seq };
}
