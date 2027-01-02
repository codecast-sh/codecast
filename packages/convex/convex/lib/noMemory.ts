// No memory: a session a person starts without it neither reads the others'
// history nor leaves any of its own to find. The flag `conversations.no_memory`
// is set once, when the session is created, and never changed (a child starts
// with its parent's, `noMemoryFor`). This file is the pure half: the words
// of the refusals and which /cli/ routes read other sessions. The one rule for
// staying out of memory and the inheritance helper live in sessionStarts.ts
// (searchSelf.ts hands the rule on). The reads that decide (noMemoryDecide.ts) and the router
// that applies them (noMemoryGate.ts) are beside it.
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
  "This session was started without memory, so it cannot read other sessions. It can still read itself and the agents it started.";
export const NO_MEMORY_TARGET_REFUSAL =
  "That session ran without memory, so other sessions cannot read it. Open it from the app.";
export const NO_MEMORY_WRITE_REFUSAL =
  "This session was started without memory, so it cannot add to the project's memory or record decisions. Decisions it asks the person to answer still work.";

/** How a listing leaves the sessions without memory out for an ordinary agent: `HANDLER` (the function behind the route takes `agent_read`, which the gate sets, and applies `leavesNoMemory` to the row it already holds), or the reason the route holds no such rows, or a limit the docs page names. */
export const HANDLER = "handler";

/** Which sessions a gated read names. */
export type ReadRule =
  /** It lists, searches or summarises sessions in general: a session without memory gets nothing; for any other agent `leaves` says how the hidden ones are left out. */
  | { reads: "listing"; leaves: string }
  /** It opens the sessions the body names under `fields` (a string or a list). With `listing`, a body that names none is a listing, and `leaves` says how it leaves them out. With `batch`, a list that names sessions the caller may not open loses those ids (the answer says how many, `left_out`) and is refused only when none is left; at most `batch` ids are checked, the number the route answers. With `starts`, the route starts a session under one the body does not name (the plan's, the project's lead): the gate sets `caller` in the body and the function decides with it (`startedByCaller`, noMemoryDecide.ts). With `trigger`, the body's `task_id` names a trigger, and the session that trigger belongs to counts as named (`triggerSession`, noMemoryDecide.ts). */
  | { reads: "targets"; fields: string[]; listing?: boolean; leaves?: string; batch?: number; starts?: true; trigger?: true }
  /** It is never refused. A session without memory is answered without the project's memory: the gate sets `no_memory` in the body. */
  | { reads: "withheld" }
  /** It is never refused: a work object (a task, a trigger, a priority, a proposal, a role's brief, a page's state) stays readable, and the function behind the route leaves out the sessions it holds (`sessionLeftOut`): those that ran without memory when `agent_read` is set, all of them when the caller runs without memory (`no_memory`). The gate sets both. */
  | { reads: "hides" };
/** A write that keeps something for later sessions. `pinned`: only when the body pins a doc (a project's memory is its pinned docs). */
export type WriteRule = { writes: "always" } | { writes: "pinned" };
export type RouteRule = ReadRule | WriteRule;

/** The ids `/cli/sessions` answers (getConversationsBySessionIds reads the first 100): the gate checks no more. */
export const MAX_BATCH = 100;

const L = (leaves: string): ReadRule => ({ reads: "listing", leaves });
const T = (...fields: string[]): ReadRule => ({ reads: "targets", fields });

/** Every /cli/ route that reads other sessions, or writes memory, and how. Any other route is in noMemoryRouteList.ts, as one that does neither: noMemory.guard.test.ts fails on a route in neither, so a new route has to choose. */
export const MEMORY_ROUTES: Record<string, RouteRule> = {
  "/cli/search": L(HANDLER),
  "/cli/feed": L(HANDLER),
  "/cli/similar": L(HANDLER),
  "/cli/blame": L(HANDLER),
  "/cli/timeline": L("it lists work items (tasks, landings), and reads no conversation row"),
  "/cli/typed": L(HANDLER),
  "/cli/viewed": L(HANDLER),
  "/cli/decisions": L(HANDLER),
  "/cli/patterns": L(HANDLER),
  "/cli/patterns/show": L(HANDLER),
  "/cli/bookmark/list": L(HANDLER),
  "/cli/org/sessions-under": L(HANDLER),
  "/cli/org/scope-feed": L(HANDLER),
  "/cli/org/scope-summary": L(HANDLER),
  "/cli/org/tree": L(HANDLER),
  "/cli/org/loose": L(HANDLER),
  "/cli/org/health": L(HANDLER),
  "/cli/sharing/sessions": L(HANDLER),
  "/cli/org/analysis-inputs": L("it does not yet: another agent's answer still counts and lists them (docs/architecture/no-memory.md names it as a limit)"),
  "/cli/reviews/transcript": L("a review keeps its own transcript, and holds no conversation row"),
  "/cli/moments/ls": L("a moment is an event another product posted, and holds no conversation row"),
  "/cli/moments/show": L("a moment is an event another product posted, and holds no conversation row"),
  "/cli/moments/body": L("a moment is an event another product posted, and holds no conversation row"),
  "/cli/work/history": L("a task's attempts and verdicts hold no conversation row"),
  "/cli/blame/resolve": L(HANDLER),
  "/cli/suggestion-profile": L("the profile is mined from the typed lines of sessions, and getRecentUserInputs skips a session without memory, so no line of one is in it"),
  "/cli/inbox": { reads: "targets", fields: ["session_ids"], listing: true, leaves: HANDLER, batch: MAX_BATCH },
  "/cli/sessions": { reads: "targets", fields: ["session_ids"], batch: MAX_BATCH },
  "/cli/sessions/queue": T("session"),
  "/cli/sessions/advise": T("session"),
  "/cli/goals/show": T("session"),
  "/cli/goals/control": T("session"),
  "/cli/work/context": { reads: "hides" },
  "/cli/pr/show": { reads: "hides" },
  "/cli/code-changes/get": { reads: "hides" },
  "/cli/docs/list": { reads: "hides" },
  "/cli/docs/search": { reads: "hides" },
  "/cli/sessions/resume": T("session"),
  "/cli/sessions/restart": T("session"),
  "/cli/sessions/hibernate": T("session"),
  "/cli/sessions/switch": T("session", "conversation_id"),
  "/cli/ship/run": T("session"),
  "/cli/org/where": T("session"),
  "/cli/sessions/phone-handoff": T("session"),
  "/cli/sessions/rename": T("session"),
  "/cli/work/snippet": T("conversation_id"),
  "/cli/work/get": { reads: "hides" },
  "/cli/work/shepherd": { reads: "hides" },
  "/cli/tasks/list": { reads: "hides" },
  "/cli/priorities/list": { reads: "hides" },
  "/cli/priorities/show": { reads: "hides" },
  "/cli/priorities/history": { reads: "hides" },
  "/cli/route": { reads: "hides" },
  "/cli/deploys/targets": { reads: "hides" },
  "/cli/vault/events": { reads: "hides" },
  "/cli/sessions/owners": { reads: "hides" },
  "/cli/projects/outputs": { reads: "hides" },
  "/cli/priorities/check": { reads: "hides" },
  "/cli/priorities/move": { reads: "hides" },
  "/cli/priorities/rename": { reads: "hides" },
  "/cli/priorities/done": { reads: "hides" },
  "/cli/priorities/merge": { reads: "hides" },
  "/cli/priorities/session-move": { reads: "hides" },
  "/cli/priorities/session-not-this": { reads: "hides" },
  "/cli/priorities/set-aside": { reads: "hides" },
  "/cli/priorities/close": { reads: "hides" },
  "/cli/priorities/snooze": { reads: "hides" },
  "/cli/priorities/restore": { reads: "hides" },
  "/cli/org/proposals": { reads: "hides" },
  "/cli/org/proposal": { reads: "hides" },
  "/cli/brief/get": { reads: "hides" },
  "/cli/artifacts/state": { reads: "hides" },
  "/cli/sessions/state/set": T("session"),
  "/cli/sessions/state/get": T("session"),
  // A task named without a session reads the sessions tied to it: another agent is left out those without memory (originator.ts taskChains), and a session without memory is not answered.
  "/cli/sessions/originator": { reads: "targets", fields: ["conversation_id"], listing: true, leaves: HANDLER },
  "/cli/read": T("conversation_id"),
  "/cli/read/ask": T("conversation_id"),
  "/cli/export": T("conversation_id"),
  "/cli/tree": T("conversation_id"),
  "/cli/handoff": T("conversation_id"),
  "/cli/fork": T("conversation_id"),
  "/cli/terminal/pane": T("conversation_id"),
  "/cli/terminal/watch": T("conversation_id"),
  "/cli/session-links": T("session_id"),
  // A start that names the session it nests under, comes from or continues: the new session reads that one's tree, and the caller writes its prompt.
  "/cli/spawn": T("parent_session", "spawner_session", "handoff_from_session"),
  "/cli/tasks/create": T("created_by_session_ref", "created_by_conversation_id"),
  "/cli/tasks/update": { reads: "targets", fields: ["created_by_session_ref"], trigger: true },
  "/cli/workflow-runs/create": { reads: "targets", fields: ["spawner_session"], starts: true },
  "/cli/work/spawn": { reads: "targets", fields: [], starts: true },
  "/cli/projects/context": { reads: "withheld" },
  "/cli/decisions/add": { writes: "always" },
  "/cli/patterns/add": { writes: "always" },
  "/cli/docs/create": { writes: "pinned" },
  "/cli/docs/update": { writes: "pinned" },
  "/cli/docs/patch": { writes: "pinned" },
};

/** The routes whose function takes `agent_read`: for these the gate sets it when the request names an agent session. */
export function takesAgentRead(rule: RouteRule): boolean {
  if ("writes" in rule || rule.reads === "withheld") return false;
  return rule.reads === "hides" || rule.leaves === HANDLER;
}

/** The sessions a body names for a targets rule; empty when it names none. A batch rule looks at no more than its cap. */
export function namedSessions(rule: ReadRule, body: Record<string, unknown> | null): string[] {
  if (rule.reads !== "targets" || !body) return [];
  const out: string[] = [];
  for (const field of rule.fields) {
    const value = body[field];
    for (const one of (Array.isArray(value) ? value : [value]).slice(0, rule.batch ?? Infinity)) if (typeof one === "string" && one.trim()) out.push(one.trim());
  }
  return out;
}

/** The refusal body every route answers with: the CLI prints `error` as it is. */
export function memoryRefusalBody(error: string): { error: string; code: "FORBIDDEN"; no_memory: true } {
  return { error, code: "FORBIDDEN", no_memory: true };
}
