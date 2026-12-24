// No memory: a session a person starts without it neither reads the others'
// history nor leaves any of its own to find. The flag `conversations.no_memory`
// is set once, when the session is created, and never changed (a child starts
// with its parent's, `noMemoryFor`). This file is the pure half: the words
// of the refusals and which /cli/ routes read other sessions. The one rule for
// staying out of memory and the inheritance helper live in searchSelf.ts. The
// reads that decide (noMemoryDecide.ts) and the router that applies them
// (noMemoryGate.ts) are beside it.
//
// It is not a sandbox. The agent runs on the person's machine and can open old
// transcripts as files; this removes the normal ways in, and says so.
import { CALLER_CONVERSATION_HEADER, CALLER_SESSION_HEADER } from "@codecast/shared/contracts/memoryCaller";

export type Caller = { session_id?: string; conversation_id?: string };

/** The session a request says it comes from. None for a person's own shell, a hook of no session and a CLI older than the header: such a call is not refused, and it is not claimed to be. */
export function callerFromHeaders(headers: { get(name: string): string | null }): Caller | null {
  const session_id = headers.get(CALLER_SESSION_HEADER)?.trim() || undefined;
  const conversation_id = headers.get(CALLER_CONVERSATION_HEADER)?.trim() || undefined;
  return session_id || conversation_id ? { session_id, conversation_id } : null;
}

export const NO_MEMORY_CALLER_REFUSAL =
  "This session was started without memory, so it cannot read other sessions or the project's memory. It can still read itself and the agents it started.";
export const NO_MEMORY_TARGET_REFUSAL =
  "That session ran without memory, so other sessions cannot read it. Open it from the app.";
export const NO_MEMORY_WRITE_REFUSAL =
  "This session was started without memory, so it cannot add to the project's memory or record decisions. Decisions it asks the person to answer still work.";

/** Which sessions a gated read names. */
export type ReadRule =
  /** It lists, searches or summarises sessions in general: a session without memory gets nothing; for any other agent the rule above leaves the hidden ones out. */
  | { reads: "listing" }
  /** It opens the sessions the body names under `fields` (a string or a list). With `listing`, a body that names none is a listing. */
  | { reads: "targets"; fields: string[]; listing?: boolean };
/** A write that keeps something for later sessions. `pinned`: only when the body pins a doc (a project's memory is its pinned docs). */
export type WriteRule = { writes: "always" } | { writes: "pinned" };
export type RouteRule = ReadRule | WriteRule;

const L: ReadRule = { reads: "listing" };
const T = (...fields: string[]): ReadRule => ({ reads: "targets", fields });

/** Every /cli/ route that reads other sessions, or writes memory, and how. Any other route is in noMemoryRouteList.ts, as one that does neither: noMemory.guard.test.ts fails on a route in neither, so a new route has to choose. */
export const MEMORY_ROUTES: Record<string, RouteRule> = {
  "/cli/search": L,
  "/cli/feed": L,
  "/cli/similar": L,
  "/cli/blame": L,
  "/cli/timeline": L,
  "/cli/typed": L,
  "/cli/viewed": L,
  "/cli/decisions": L,
  "/cli/patterns": L,
  "/cli/patterns/show": L,
  "/cli/bookmark/list": L,
  "/cli/org/sessions-under": L,
  "/cli/org/scope-feed": L,
  "/cli/org/scope-summary": L,
  "/cli/reviews/transcript": L,
  "/cli/moments/ls": L,
  "/cli/moments/show": L,
  "/cli/moments/body": L,
  "/cli/work/history": L,
  "/cli/inbox": { reads: "targets", fields: ["session_ids"], listing: true },
  "/cli/sessions": T("session_ids"),
  "/cli/read": T("conversation_id"),
  "/cli/read/ask": T("conversation_id"),
  "/cli/export": T("conversation_id"),
  "/cli/tree": T("conversation_id"),
  "/cli/handoff": T("conversation_id"),
  "/cli/session-links": T("session_id"),
  "/cli/decisions/add": { writes: "always" },
  "/cli/patterns/add": { writes: "always" },
  "/cli/docs/create": { writes: "pinned" },
  "/cli/docs/update": { writes: "pinned" },
  "/cli/docs/patch": { writes: "pinned" },
};

/** The sessions a body names for a targets rule; empty when it names none. */
export function namedSessions(rule: ReadRule, body: Record<string, unknown> | null): string[] {
  if (rule.reads !== "targets" || !body) return [];
  const out: string[] = [];
  for (const field of rule.fields) {
    const value = body[field];
    for (const one of Array.isArray(value) ? value : [value]) if (typeof one === "string" && one.trim()) out.push(one.trim());
  }
  return out;
}

/** The refusal body every route answers with: the CLI prints `error` as it is. */
export function memoryRefusalBody(error: string): { error: string; code: "FORBIDDEN"; no_memory: true } {
  return { error, code: "FORBIDDEN", no_memory: true };
}
