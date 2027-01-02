// The one query that answers for an object reference, by type: what a pill or
// card subscribes to (lib/entityDisplay on web, components/EntityPill on the
// phone) and what the prefetcher asks ahead of a click (hooks/
// useAddressedPrefetch). One place, so all three ask the same question and
// find each other's stored answer (hooks/useStoredQuery).
//
// Types with a feeder into a collection of their own have none here: pull
// requests and commits (useRepoObject), proposals (useSyncOrgProposal),
// priorities (useSyncPriorityDetail) and flows (useFlowReference).
import { api as _api } from "@codecast/convex/convex/_generated/api";
import { isConvexId, parseCallRef, parseRepoObjectId, parseReplayRef, type EntityType } from "@codecast/shared/entities";

const api = _api as any;

/**
 * Pick the right `webGet` argument for an id: a full Convex id resolves by
 * `{ id }`, a short id by `{ short_id }`. A session's short id goes whole:
 * sessions share the 7-char one, and a longer prefix (`jx7c6zkf`) is how a
 * reference says which it means. doc/project only ever carry Convex ids.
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
  if (type === "session" || type === "task" || type === "plan" || type === "trigger") return { short_id: id.toLowerCase() };
  if (type === "pr" || type === "commit") {
    // `owner/repo#482` → { repository, number }; `owner/repo@sha` → { repository, sha }.
    const ref = parseRepoObjectId(id);
    if (ref?.type === "pr") return { repository: ref.repository, number: ref.number };
    if (ref?.type === "commit") return { repository: ref.repository, sha: ref.sha };
  }
  return { id };
}

export type EntityRead = { query: any; args: Record<string, unknown> };

export function entityRead(
  type: EntityType | null,
  rawId: string,
  scope?: { conversationId: string; shareToken?: string | null } | null,
): EntityRead | null {
  switch (type) {
    case "task":
      return { query: api.tasks.webGet, args: entityQueryArgs(type, rawId) };
    case "plan":
      return { query: api.plans.webGet, args: entityQueryArgs(type, rawId) };
    case "trigger":
      return { query: api.agentTasks.webGet, args: entityQueryArgs(type, rawId) };
    case "session":
      return {
        query: api.conversations.webGet,
        args: { ...entityQueryArgs(type, rawId), ...(scope ? { in_conversation: scope.conversationId, ...(scope.shareToken ? { share_token: scope.shareToken } : {}) } : {}) },
      };
    // docs and projects are only ever addressed by a full Convex id.
    case "doc":
      return isConvexId(rawId) ? { query: api.docs.webGet, args: { id: rawId } } : null;
    case "project":
      return isConvexId(rawId) ? { query: api.projects.webGet, args: { id: rawId } } : null;
    case "initiative":
      return { query: api.initiatives.webGet, args: { ref: rawId } };
    case "decision":
      return { query: api.sessionDecisions.get, args: { decision_id: rawId } };
    case "call": {
      // A call (`cl-42`), a stretch of it (`cl-42:15-25`) or a moment of it
      // (`cl-42@12:34`): one query answers all three, the turns riding along
      // only when the reference names some, and the line said then when it
      // names a moment (the frame card's caption).
      const ref = parseCallRef(rawId);
      return ref ? { query: api.transcripts.webGetCallRef, args: { ref: ref.call, ...(ref.turns ?? {}), ...(ref.at_ms != null ? { at_ms: ref.at_ms } : {}) } } : null;
    }
    case "source":
      return { query: api.ingest.webGetSource, args: { ref: rawId } };
    case "replay":
      // A moment or stretch (`rp-N@1:23`) only says where the replay opens.
      return { query: api.replays.webGetReplay, args: { ref: parseReplayRef(rawId)?.replay ?? rawId } };
    case "issue":
      return { query: api.ingest.webGetGroup, args: { ref: rawId } };
    case "metric":
      return { query: api.metrics.webGetWatch, args: { ref: rawId } };
    case "deploy":
      return { query: api.deploys.get, args: { ref: rawId } };
    case "role":
      return { query: api.org.roleCard, args: { role_id: rawId } };
    default:
      return null;
  }
}

/** Asks which table a bare Convex id belongs to. */
export const ID_TYPE_QUERY = api.entities.resolveIdType;
