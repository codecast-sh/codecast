// Which of a person's decision cards were stale, and over what span (pl-1239, ct-111802). Pure: convex staleCards.ts
// reads the facts from the tables, and `cast decide stale` buckets the spans into per-day counts (staleDays).
//
// A card is stale when the work had already settled it while it sat in the person's queue:
// - reasked: it asks again a question the person approved earlier on the same task (else run, else session);
// - dismissed_moved_on: the person dismissed it after its own session had started a new turn and worked on;
// - pending_on_closed_task: it waited while its task was done or dropped, from the close or from its ask when it was
//   asked onto finished work (sd-6718, asked minutes after ct-110815 was done, is the plan's own example);
// - hidden_waiting: it waits now, its run still parked at its gate, yet every queue hides it (lib/superseded.ts).

export const STALE_KINDS = ["reasked", "dismissed_moved_on", "pending_on_closed_task", "hidden_waiting"] as const;
export type StaleKind = (typeof STALE_KINDS)[number];

export type CardFacts = {
  id: string;
  short_id?: string;
  status: "pending" | "answered" | "dismissed" | "withdrawn" | "checking" | "suggested";
  question: string;
  context_md?: string;
  created_at: number;
  resolved_at?: number;
  /** The task, else run, else session the card belongs to: a re-ask is the same question inside one group. */
  group: string;
  /** The chosen option's label (or typed answer) of an answered card. */
  answer_label?: string;
  /** Resolved by a person (not a role's grant, a policy, or codecast). */
  resolved_by_person: boolean;
  /** When its task last became done or dropped, while it still is. */
  task_closed_at?: number;
  /** When its asking session started work on a new turn after the ask (session-asked cards only). */
  moved_on_at?: number;
  /** Pending now, its run paused at its gate, and judged superseded so every queue hides it. */
  hidden_now?: boolean;
};

export type StaleCard = { id: string; short_id?: string; kind: StaleKind; from: number; until: number; after?: string };

/** An answer that lets the work go ahead: what a re-ask would make a person give again. */
export function isApproval(label: string | undefined): boolean {
  return !!label && /^\s*(approve|approved|ship|yes|land|merge|allow|accept|go|ok|okay|lgtm|run)\b/i.test(label);
}

const norm = (s: string) => s.replace(/\s+/g, " ").trim().toLowerCase();
const REASK_HEAD = /^\*\*Asked again\.\*\*[^\n]*?\bon (sd-\d+)/;

/** Shorter than this between the work settling and the card closing is the system closing it, not a person seeing it. */
export const SETTLE_GRACE_MS = 60_000;

const approvedBefore = (p: CardFacts, c: CardFacts) => p.id !== c.id && p.status === "answered" && isApproval(p.answer_label) && p.resolved_at !== undefined && p.resolved_at <= c.created_at;

/** Every stale span among `cards`, one per card and kind. A card that never reached a queue (checking, suggested) is never stale. */
export function classifyStaleCards(cards: readonly CardFacts[], now: number): StaleCard[] {
  const byShort = new Map(cards.filter((c) => c.short_id).map((c) => [c.short_id!, c]));
  const byGroup = new Map<string, CardFacts[]>();
  for (const c of cards) byGroup.set(c.group, [...(byGroup.get(c.group) ?? []), c]);
  const out: StaleCard[] = [];
  for (const c of cards) {
    if (c.status === "checking" || c.status === "suggested") continue;
    const end = c.resolved_at ?? now;
    const push = (kind: StaleKind, from: number, after?: string) => out.push({ id: c.id, short_id: c.short_id, kind, from, until: Math.max(from, end), ...(after ? { after } : {}) });

    // The earlier approval it repeats: the one its "Asked again" line names, else an approved card with the same question.
    const named = byShort.get(c.context_md?.match(REASK_HEAD)?.[1] ?? "");
    const prev = named && approvedBefore(named, c)
      ? named
      : (byGroup.get(c.group) ?? []).find((p) => approvedBefore(p, c) && norm(p.question) === norm(c.question));
    if (prev) push("reasked", c.created_at, prev.short_id ?? prev.id);

    if (c.status === "dismissed" && c.resolved_by_person && c.moved_on_at !== undefined && c.resolved_at !== undefined && c.moved_on_at < c.resolved_at) {
      push("dismissed_moved_on", c.moved_on_at);
    }

    if (c.task_closed_at !== undefined && (c.status === "pending" || c.resolved_at !== undefined)) {
      const from = Math.max(c.created_at, c.task_closed_at);
      if (end - from > SETTLE_GRACE_MS) push("pending_on_closed_task", from);
    }

    if (c.status === "pending" && c.hidden_now) push("hidden_waiting", now);
  }
  return out;
}

export type StaleDay = { day: string; total: number; kinds: Record<StaleKind, string[]> };

/** A local calendar day, YYYY-MM-DD. */
const dayKey = (at: number) => {
  const d = new Date(at);
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;
};

/**
 * One row per local day from `since` to `now`, oldest first: the distinct cards stale at any time that day, in total
 * and by kind. A card stale across several days counts on each, so a day reads zero only when nothing stale sat in
 * the queue that day.
 */
export function staleDays(stale: readonly StaleCard[], since: number, now: number): StaleDay[] {
  const days: StaleDay[] = [];
  const byKey = new Map<string, StaleDay>();
  const start = new Date(since);
  start.setHours(0, 0, 0, 0);
  for (const d = start; d.getTime() <= now; d.setDate(d.getDate() + 1)) {
    const row: StaleDay = { day: dayKey(d.getTime()), total: 0, kinds: { reasked: [], dismissed_moved_on: [], pending_on_closed_task: [], hidden_waiting: [] } };
    days.push(row);
    byKey.set(row.day, row);
  }
  const cards = new Map<string, Set<string>>();
  for (const s of stale) {
    const name = s.short_id ?? s.id;
    const d = new Date(Math.max(s.from, since));
    d.setHours(0, 0, 0, 0);
    for (; d.getTime() <= Math.min(s.until, now); d.setDate(d.getDate() + 1)) {
      const row = byKey.get(dayKey(d.getTime()));
      if (!row) continue;
      if (!row.kinds[s.kind].includes(name)) row.kinds[s.kind].push(name);
      const seen = cards.get(row.day) ?? new Set<string>();
      seen.add(name);
      cards.set(row.day, seen);
    }
  }
  for (const row of days) row.total = cards.get(row.day)?.size ?? 0;
  return days;
}
