// Which of a person's decision cards were stale, and over what span (pl-1239, ct-111802). Pure: convex staleCards.ts
// reads the facts from the tables, and `cast decide stale` buckets the spans into per-day counts (staleDays).
//
// A card is stale when the work had already settled it while it sat in the person's queue:
// - reasked: it asks again a question the person approved earlier on the same task (else run, else session), and names
//   no new reason: a finding that sent the change back, or a gated path the approved change did not touch (ct-115264);
// - dismissed_settled: the person dismissed it a while after their own words had already answered it elsewhere, in its
//   asking session or on its page (ct-102629's case). A dismissal with no such words, or in the same sitting as them, is
//   the person declining the card, which is not stale;
// - pending_on_closed_task: it waited while its task was done or dropped, from the close or from its ask when it was
//   asked onto finished work (sd-6718, asked minutes after ct-110815 was done, is the plan's own example);
// - time_passed: it waited past the time it gave for an answer (contracts/decisionUntil.ts); a time moved since counts
//   from the new one;
// - hidden_waiting: it waits now, its run still parked at its gate, yet every queue hides it (lib/superseded.ts).

import { parseDecisionAnswer } from "./decisionAnswers";
import { keysAskedFor } from "./keyAccessCard";
import { stripInjectionNoise } from "./machineMessages";

export const STALE_KINDS = ["reasked", "dismissed_settled", "pending_on_closed_task", "time_passed", "hidden_waiting"] as const;
export type StaleKind = (typeof STALE_KINDS)[number];

export type CardFacts = {
  id: string;
  short_id?: string;
  status: "pending" | "answered" | "dismissed" | "withdrawn" | "checking" | "suggested";
  question: string;
  context_md?: string;
  reask?: { previous?: string; since: string[] };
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
  /** When the person's own words first reached the record after the ask and before it closed: a prompt they typed into
   *  its asking session (session-asked cards only), or a comment they left on its page. */
  person_said_at?: number;
  /** The time it was good until, if it gave one. */
  until_at?: number;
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

/** A dismissal this soon after the person's own words is one sitting: they answered in words instead of an option and
 *  cleared the card, as sd-6217 (16 s) and sd-7342 (28 s) were. Past it the card sat answered, as sd-7325 did (17 min). */
export const SITTING_MS = 5 * 60_000;

/** A prompt a person typed: not a wire frame another session or the harness injected (`<session-message>`,
 *  `<scheduled-task>`, …) and not their answer to some card, which is that card's business. */
export function isTypedWords(content: string | undefined): boolean {
  const t = stripInjectionNoise(content ?? "").trim();
  return !!t && !t.startsWith("<") && !parseDecisionAnswer(t);
}

/** The lines a re-asked card lists under its "Asked again" head: what sent the run back since the answer (convex
 *  lib/gateReask.ts reaskNote). */
export function reaskSinceLines(contextMd: string | undefined): string[] {
  const block = contextMd?.match(/^\*\*Asked again\.\*\*[^\n]*\n((?:- [^\n]*(?:\n|$))*)/)?.[1] ?? "";
  return block.split("\n").map((l) => l.replace(/^- /, "").trim()).filter(Boolean);
}

// What a check or a reviewer found in the change: a real reason to ask again (since ct-110217 the card lists it). A conflict, a rebase, a wait in line or an
// empty "found something:" (its only detail was a link) is not one.
const FINDING = /^(?:CI or a review found something:\s*\S|The reviewer (?:asked for changes|rejected the change)|The check or the reviewer found work|The project's check failed on the change|The evals scored the change worse)/;
const GATED = /^A person decides at the approval card: it (?:changes|edits) /;

/** The paths a gate line names in its parentheses, less any the card's cut ended mid-way. */
function gatedPaths(line: string): string[] {
  if (!GATED.test(line)) return [];
  return [...line.matchAll(/\(([^)]*)\)?/g)].flatMap((m) => m[1].split(",")).map((p) => p.trim()).filter((p) => p && !p.includes("…") && !p.includes("..."));
}

/**
 * Whether a re-asked card names a reason the approval it follows did not cover: a finding, or a gated path that the
 * approved card did not already name. A gate the approved card never mentioned is not shown to be new (the paths may
 * have been there all along, as on sd-6694, whose whole change was the broker's prompts), so it does not count.
 */
export function reaskHasNewReason(c: Pick<CardFacts, "context_md" | "reask">, approved: Pick<CardFacts, "context_md" | "reask">): boolean {
  const since = c.reask?.since ?? reaskSinceLines(c.context_md);
  if (since.some((l) => FINDING.test(l))) return true;
  const before = (approved.reask?.since ?? reaskSinceLines(approved.context_md)).flatMap(gatedPaths);
  if (!before.length) return false;
  return since.flatMap(gatedPaths).some((p) => !before.includes(p) && !(approved.context_md ?? "").includes(p));
}

/** Whether two cards put the same question. A key-access card's title holds only the session's reason, so its keys say it. */
function sameQuestion(a: CardFacts, b: CardFacts): boolean {
  const [ka, kb] = [keysAskedFor(a.context_md), keysAskedFor(b.context_md)];
  return ka || kb ? ka === kb : norm(a.question) === norm(b.question);
}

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
    const named = byShort.get(c.reask?.previous ?? c.context_md?.match(REASK_HEAD)?.[1] ?? "");
    const prev = named && approvedBefore(named, c)
      ? named
      : (byGroup.get(c.group) ?? []).find((p) => approvedBefore(p, c) && sameQuestion(p, c));
    if (prev && !reaskHasNewReason(c, prev)) push("reasked", c.created_at, prev.short_id ?? prev.id);

    if (c.status === "dismissed" && c.resolved_by_person && c.person_said_at !== undefined && c.resolved_at !== undefined && c.resolved_at - c.person_said_at > SITTING_MS) {
      push("dismissed_settled", c.person_said_at);
    }

    if (c.task_closed_at !== undefined && (c.status === "pending" || c.resolved_at !== undefined)) {
      const from = Math.max(c.created_at, c.task_closed_at);
      if (end - from > SETTLE_GRACE_MS) push("pending_on_closed_task", from);
    }

    if (c.until_at !== undefined && (c.status === "pending" || c.resolved_at !== undefined)) {
      const from = Math.max(c.created_at, c.until_at);
      if (end - from > SETTLE_GRACE_MS) push("time_passed", from);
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
    const row: StaleDay = { day: dayKey(d.getTime()), total: 0, kinds: Object.fromEntries(STALE_KINDS.map((k) => [k, []])) as unknown as StaleDay["kinds"] };
    days.push(row);
    byKey.set(row.day, row);
  }
  const cards = new Map<string, Set<string>>();
  for (const s of stale) {
    if (!STALE_KINDS.includes(s.kind)) continue; // a newer server's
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
