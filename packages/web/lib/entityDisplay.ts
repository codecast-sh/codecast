import { createContext, useContext, useMemo } from "react";
import { useStoredQuery } from "../hooks/useStoredQuery";
import { useRepoObject } from "../hooks/useRepoObject";
import { entityQueryArgs, entityRead, ID_TYPE_QUERY } from "./entityReads";
import { entityRoute, personRefOf, isConvexId, entityTypeFromId, entityReferenceLabel, entityShortLabel, parseRepoObjectId, parseCallRef, callRefId, callRefLabelSuffix, parseProposalChangeRef, proposalChangeRefId, proposalChangeLabelSuffix, parseReplayRef, replayRefLabelSuffix, flowSlugOf, type EntityType } from "./entityLinks";
import { replayTitle } from "../components/ops/opsModel";
import { deployTitle } from "./line/deployWords";
import { repoObjectRefOf, repoObjectTitle } from "./repoObjects";
import { findEntityInStore, heldSessionTitle, entityTypeInStore, resolveAssigneeInfo } from "./liveEntities";
import { useInboxStore } from "../store/inboxStore";
import { useSyncOrgProposal } from "../hooks/useSyncOrgProposals";
import { useCallPlaces } from "../hooks/useSyncCalls";
import { callTitle } from "./calls/roomLabels";
import { useFlowReference } from "../hooks/useFlowObject";
import { usePriorityDetail, useSyncPriorityDetail } from "../hooks/usePriorityDetail";
import { useCodeChange } from "../hooks/useCodeChanges";
import { teamMembersOf } from "./activeTeam";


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
  change: "Change",
};


export { entityQueryArgs } from "./entityReads";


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
  /** The server has answered, now or on an earlier visit (entity may still be null = no access). */
  served: boolean;
  /** The server answered with nothing (no access, or gone): `entity` is then
   *  only the local store's copy, which may be stale. */
  denied: boolean;
  /** The title this client holds for a session named by its short id, while
   *  the server says which session that is. `entity` stays empty until then. */
  pendingTitle?: string;
  /** A change's read did not come (a server without the function): nothing more is on its way. */
  failed?: boolean;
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
  const { data: resolvedType } = useStoredQuery(ID_TYPE_QUERY, !typeProp && !isDocRef && looksConvex && !storeType ? { id: rawId } : "skip");
  const type: EntityType | null =
    fixture?.type ?? typeProp ?? (isDocRef ? "doc" : looksConvex ? storeType ?? resolvedType ?? null : entityTypeFromId(rawId));
  const isTrigger = type === "trigger";
  const isRepoObject = type === "pr" || type === "commit";
  const scope = useContext(ReferenceScopeContext);
  const changeRef = type === "proposal" ? parseProposalChangeRef(rawId) : null;
  const callRef = type === "call" ? parseCallRef(rawId) : null;
  const replayRef = type === "replay" ? parseReplayRef(rawId) : null;

  // Local-first: the client usually already holds this row, so paint the title
  // on the FIRST frame instead of flashing the raw id until the query answers.
  // Read once and non-reactively (getState, not a subscription) — a reference
  // must not re-render on the churn of a collection with thousands of rows; the
  // live query below is what keeps the label fresh.
  const seed = useMemo(
    () => {
      const held = live && type ? findEntityInStore(useInboxStore.getState(), type, replayRef?.replay ?? rawId) : undefined;
      // Several sessions can share a short id and the store holds only some of
      // them, so a row found by one is not known to be the session meant: a
      // click or a send must not go to it. Only its title is used, below.
      return type === "session" && held && String(held._id) !== rawId ? undefined : held;
    },
    [live, type, rawId, replayRef?.replay],
  );
  const heldTitle = useMemo(
    () => (live && type === "session" && !looksConvex ? heldSessionTitle(useInboxStore.getState(), rawId) : undefined),
    [live, type, looksConvex, rawId],
  );

  // One query per reference (lib/entityReads): it keeps the row live, and an
  // object no collection holds is kept in the store as this query's answer, so
  // the next transcript that names it paints it at once. A role the org tree
  // holds asks nothing: a pill on every line must not open a query apiece.
  // No-throw: a reference must degrade to its id, not crash the view, when a
  // deployed client names a function the backend does not have yet.
  const read = live && !(type === "role" && seed) ? entityRead(type, rawId, scope) : null;
  const answer = useStoredQuery(read?.query ?? ID_TYPE_QUERY, (read?.args ?? "skip") as any, { keep: !seed });

  // Types fed into a collection of their own. The row is read back from the
  // store, so a card's verdicts (store actions) paint on the same row the
  // reference resolves to, and a row the store holds never waits for its feed.
  // One change of a proposal (`op-55#3`) is fed, read and named as its
  // proposal: the number only says which change the reader is pointed at.
  const proposalFeed = useSyncOrgProposal(live && type === "proposal" ? changeRef?.proposal ?? rawId : null);
  const proposalRow = useInboxStore((s) => (live && type === "proposal" ? findEntityInStore(s, "proposal", rawId) : undefined));
  const proposal = type === "proposal" ? proposalRow ?? (proposalFeed.ready ? null : undefined) : undefined;
  // A pull request or commit reference resolves by repository and number/sha,
  // or by Convex id: a `owner/repo#482` nobody holds reads as text.
  const repoArgs = live && type && isRepoObject ? entityQueryArgs(type, rawId) : null;
  const repoObject = useRepoObject(repoArgs ? (type as "pr" | "commit") : null, rawId, repoArgs && (repoArgs.id || repoArgs.repository) ? repoArgs : null);
  // A flow (`flow:change`) is the flow of that name where it is read, shipped or the team's, else the viewer's own.
  const namedFlow = useFlowReference(live && type === "flow" ? flowSlugOf(rawId) : null);
  const flow = useMemo(() => (namedFlow ? { ...namedFlow, _id: namedFlow.workflowId ?? rawId, short_id: `flow:${namedFlow.slug}`, title: namedFlow.label } : namedFlow), [namedFlow, rawId]);
  // A priority (`pri-N`): priorities.show into priorityDetails, laid over the
  // workspace list's row (lib/priorityDetail), so the pill, its card and the
  // page paint the same row. One `show` refuses reads as no access, whatever
  // the store held.
  const priorityFeed = useSyncPriorityDetail(live && type === "priority" ? rawId : null);
  const priorityRow = usePriorityDetail(live && type === "priority" ? rawId : null);
  const priorityRefused = type === "priority" && priorityFeed.refused;
  const priority = type === "priority" ? (priorityRefused ? null : priorityRow ?? (priorityFeed.ready ? null : undefined)) : undefined;

  // A code change (`chg-N`) is store-fed the same way (hooks/useCodeChanges): one codeChanges.get, which the pill, its
  // card and its page share, into the record and its detail. One the server refuses reads as no access.
  const codeChangeRead = useCodeChange(live && type === "change" ? rawId : null);
  const codeChange = type === "change" ? (codeChangeRead.refused ? null : codeChangeRead.change ?? (codeChangeRead.ready ? null : undefined)) : undefined;

  // A live answer first, then the row a collection holds (its own feed keeps
  // it fresh), then the answer kept from an earlier visit.
  const served = fixtures ? fixture?.entity ?? null
    : type === "proposal" ? proposal
    : type === "priority" ? priority
    : type === "change" ? codeChange
    : type === "flow" ? flow
    : read ? (answer.live ? answer.data : seed ?? answer.data)
    : undefined;
  const entity: any = fixtures ? served : isRepoObject ? repoObject.entity ?? seed : priorityRefused || codeChangeRead.refused ? null : served ?? seed;
  // An untitled call is named by where it happened ("Huddle in <session>"),
  // by the same rule the Calls list and its page use (callTitle).
  const callRow = type === "call" && entity?.room_key ? entity : null;
  const callRows = useMemo(() => (callRow ? [callRow] : []), [callRow]);
  const callPlaces = useCallPlaces(callRows);
  const callName = useInboxStore((s) =>
    callRow ? callTitle({ ...callRow, place: callPlaces[String(callRow._id)] }, s as any) : undefined,
  );

  const pendingTitle = !entity && served === undefined ? heldTitle : undefined;

  // One label rule for every type, shared with mobile: the reference reads as
  // the object's NAME, and the id moves to the detail surfaces. A trigger
  // prefers its display_title — the generated short name, not the whole
  // prompt's first line.
  const resolvedTitle: string | undefined =
    (isTrigger ? entity?.display_title : undefined) || (type === "decision" ? entity?.question : undefined) || callName || (type === "replay" ? replayTitle(entity) : undefined) || (type === "deploy" && entity ? deployTitle(entity) : undefined) || (isRepoObject && type ? repoObjectTitle(type, entity) : undefined) || entity?.title || entity?.display_title || entity?.name || pendingTitle;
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
  const routeId = isRepoObject && type ? repoObjectRefOf(type, entity, 40) ?? rawId : callRef ? callRefId(entity?._id ?? callRef.call, callRef.turns, callRef.at_ms) : changeRef ? proposalChangeRefId(entity?.short_id ?? changeRef.proposal, changeRef.seq) : replayRef ? rawId.toLowerCase() : type === "person" ? (entity?._id ? personRefOf(entity) : rawId) : ((type === "initiative" || type === "project" || type === "role" || type === "proposal" || type === "decision" || type === "source" || type === "replay" || type === "issue" || type === "metric" || type === "deploy" || type === "flow" || type === "priority" || type === "change") && entity?.short_id) || (entity?._id ?? rawId);
  const href = (type === "session" ? sharedSessionHref(entity) : null) ?? entityRoute(type ?? "session", routeId) ?? "#";

  return { rawId, type, entity, served: fixtures ? true : isRepoObject ? repoObject.ready : read ? answer.data !== undefined : served !== undefined, denied: !fixtures && !isRepoObject && served === null, failed: type === "change" && !!codeChangeRead.error, pendingTitle, status: entity?.status, label, fullLabel, shortLabel, href, changeSeq: changeRef?.seq };
}
