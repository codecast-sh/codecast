// The queue's grouping (docs/architecture/decisions-as-documents.md D5): ONE
// queue of single decisions. A stack is only a named group inside it, drawn
// when it gathers two or more of the viewer's open asks (a batch to clear in
// one sitting); a stack holding one is that one card, filed like any other.
// Then everything else by scope, then the advisory asks whose agent is
// already going ahead on its default, then the rows a role holds under a
// grant ("with a lead", collapsed: a person need not read them).
//
// Pure so the order is testable: the queue's order silently becomes the
// reader's priorities, and a grouping that shifts under them is unusable.
import type { SessionDecisionItem, DecisionStackItem } from "../store/inboxStore";
import { isPriorityCard } from "@codecast/shared/contracts/priorityCard";

export type DecisionGroup =
  | { kind: "stack"; key: string; stack: DecisionStackItem; items: SessionDecisionItem[] }
  | { kind: "role"; key: string; roleId: string; items: SessionDecisionItem[] }
  | { kind: "scope"; key: string; scopeKey: string; items: SessionDecisionItem[] }
  | { kind: "default"; key: string; items: SessionDecisionItem[] };

/** How many of the viewer's open asks make a stack a group of its own. */
export const STACK_GROUP_MIN = 2;

// The scope a decision files under when it is in no stack and no role holds
// it: the task's project, else its plan, else the asking role, else the
// session it came from ("session:<conversation id>"). A priority card files
// under "priorities": it is its person's, never its session's (isPriorityCard).
export const PRIORITIES_SCOPE = "priorities";
export function decisionScopeKey(d: Pick<SessionDecisionItem, "scope_keys" | "conversation_id" | "priority_card">): string {
  if (isPriorityCard(d)) return PRIORITIES_SCOPE;
  const keys = d.scope_keys ?? [];
  const pick = (prefix: string) => keys.find((k) => k.startsWith(prefix));
  return pick("project:") ?? pick("plan:") ?? pick("role:") ?? `session:${d.conversation_id}`;
}

function oldestFirst(a: SessionDecisionItem, b: SessionDecisionItem): number {
  // A blocking ask parks its session; it outranks an advisory one of the same age class.
  return Number(b.blocking) - Number(a.blocking) || a.created_at - b.created_at;
}

// A stack's due (the-line.md L10): the policy's due_at against now. Overdue
// is red on the group header and sorts the stack first; open stacks with no
// due keep the server's order.
export type StackDue = { text: string; overdue: boolean; at: number };

export function stackDue(policy: Pick<DecisionStackItem["policy"], "due_at"> | undefined, now: number): StackDue | null {
  const at = policy?.due_at;
  if (!at) return null;
  const diff = Math.abs(at - now);
  const minutes = Math.floor(diff / 60_000);
  const hours = Math.floor(minutes / 60);
  const days = Math.floor(hours / 24);
  const span = minutes < 1 ? "now" : minutes < 60 ? `${minutes}m` : hours < 48 ? `${hours}h` : `${days}d`;
  if (at <= now) return { text: span === "now" ? "due now" : `overdue ${span}`, overdue: true, at };
  return { text: `due in ${span}`, overdue: false, at };
}

// Overdue stacks first (the longest overdue first), then the rest in the
// order given (the server's: open first, newest first).
export function sortStacksByDue<T extends { policy: DecisionStackItem["policy"] }>(stacks: T[], now: number): T[] {
  const overdue = (s: T) => stackDue(s.policy, now)?.overdue ?? false;
  return [...stacks].sort((a, b) => {
    const oa = overdue(a), ob = overdue(b);
    if (oa !== ob) return oa ? -1 : 1;
    if (oa && ob) return (a.policy.due_at ?? 0) - (b.policy.due_at ?? 0);
    return 0;
  });
}

export function groupDecisions(
  pending: SessionDecisionItem[],
  stacks: Record<string, DecisionStackItem> | DecisionStackItem[],
  now: number = Date.now(),
): DecisionGroup[] {
  const stackById = new Map<string, DecisionStackItem>();
  for (const s of sortStacksByDue(Array.isArray(stacks) ? stacks : Object.values(stacks), now)) stackById.set(s._id, s);

  const open = pending.filter((d) => d.status === "pending");
  const inStack = new Map<string, SessionDecisionItem[]>();
  for (const d of open) {
    if (d.stack_id && stackById.has(d.stack_id)) inStack.set(d.stack_id, [...(inStack.get(d.stack_id) ?? []), d]);
  }
  for (const [id, items] of inStack) if (items.length < STACK_GROUP_MIN) inStack.delete(id);

  const byRole = new Map<string, SessionDecisionItem[]>();
  const byScope = new Map<string, SessionDecisionItem[]>();
  const onDefault: SessionDecisionItem[] = [];
  for (const d of open) {
    if (d.stack_id && inStack.has(d.stack_id)) continue;
    if (d.holder?.kind === "role") {
      byRole.set(d.holder.id, [...(byRole.get(d.holder.id) ?? []), d]);
    } else if (!d.blocking) {
      onDefault.push(d);
    } else {
      const key = decisionScopeKey(d);
      byScope.set(key, [...(byScope.get(key) ?? []), d]);
    }
  }

  const out: DecisionGroup[] = [];
  // Overdue stacks first, then the order the server lists them (open first,
  // newest first); members in the stack's own order, unknown members last by age.
  for (const stack of stackById.values()) {
    const items = inStack.get(stack._id);
    if (!items?.length) continue;
    const order = new Map(stack.decision_ids.map((id, i) => [id, i]));
    items.sort((a, b) => (order.get(a._id) ?? 1e9) - (order.get(b._id) ?? 1e9) || oldestFirst(a, b));
    out.push({ kind: "stack", key: `stack:${stack._id}`, stack, items });
  }
  // Scope groups: the one with the oldest blocking ask first, so the order
  // is the same monotone age rule the flat queue uses.
  const scopeGroups = Array.from(byScope.entries()).map(([scopeKey, items]) => {
    items.sort(oldestFirst);
    return { kind: "scope" as const, key: `scope:${scopeKey}`, scopeKey, items };
  });
  scopeGroups.sort((a, b) => oldestFirst(a.items[0], b.items[0]));
  out.push(...scopeGroups);
  // Advisory asks: nothing is parked on them, so they follow what is.
  if (onDefault.length) out.push({ kind: "default", key: "default", items: onDefault.sort(oldestFirst) });
  // Role-held rows last and collapsed: a lead will answer them.
  for (const [roleId, items] of byRole) {
    items.sort(oldestFirst);
    out.push({ kind: "role", key: `role:${roleId}`, roleId, items });
  }
  return out;
}

// The stack checklist's cursor: the first pending member, or the one after
// the given position, wrapping. Keys 1 to 9 answer the CURRENT member's
// options; next / previous move the cursor.
export function stackCursor(memberIds: string[], pendingIds: Set<string>, current: string | null, dir: 0 | 1 | -1): string | null {
  const order = memberIds.filter((id) => pendingIds.has(id));
  if (order.length === 0) return null;
  const i = current ? order.indexOf(current) : -1;
  if (dir === 0) return i >= 0 ? order[i] : order[0];
  if (i < 0) return dir === 1 ? order[0] : order[order.length - 1];
  return order[(i + dir + order.length) % order.length];
}

// Advisory members with a declared default: the ones "answer all defaults"
// resolves. Blocking members never auto answer (D5).
export function advisoryDefaults(items: SessionDecisionItem[]): Array<{ id: string; index: number }> {
  return items
    .filter((d) => d.status === "pending" && !d.blocking && d.default_option !== undefined && d.kind !== "form")
    .map((d) => ({ id: d._id, index: d.default_option as number }));
}
