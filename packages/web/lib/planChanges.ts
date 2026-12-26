// What the plan page's Changes view needs beyond the diff itself (docs/architecture/plan-review.md P9): which earlier rounds
// can be compared with, which of the person's sent notes sit on the round compared with, and where each lands. Pure.
import { diffPlanRounds, placeEarlierNote, type EarlierNotePlace, type PlanDiff, type PlanUnit } from "./planRoundDiff";

/** The rounds before `round` that this plan has a card for, newest first: the ones the page can offer to compare with. */
export function earlierRounds(rows: Iterable<{ plan_review?: { plan_id: string; round: number } | null } | undefined>, planId: string, round: number): number[] {
  const seen = new Set<number>();
  for (const r of rows) if (r?.plan_review && String(r.plan_review.plan_id) === planId && r.plan_review.round < round) seen.add(r.plan_review.round);
  return [...seen].sort((a, b) => b - a);
}

/** A sent note of the person's, as the store holds it (convex plan_notes through planReviewState). */
export type SentNoteRow = { _id: string; plan_id: string; round: number; quote: string; body: string; block_index: number; created_at: number; sent_at: number };

export type PlacedNote = { note: SentNoteRow; place: EarlierNotePlace };

export type ChangesView = {
  /** Names the pair of texts: a page keyed on it draws fresh when either changes. */
  id: string;
  was: PlanUnit[];
  now: PlanUnit[];
  diff: PlanDiff;
  /** The round compared with. */
  against: number;
  notes: PlacedNote[];
  /** Units of the newer round that carry an earlier note. */
  notedUnits: ReadonlySet<number>;
  /** Units of the earlier round that are gone and carry an earlier note. */
  notedGone: ReadonlySet<number>;
  /** Earlier notes with no block of their own. */
  hasLost: boolean;
};

type Compared = { id: string; was: PlanUnit[]; now: PlanUnit[]; diff: PlanDiff };
const cache = new Map<string, Compared>();
const hash = (s: string): number => { let h = 5381; for (let i = 0; i < s.length; i++) h = ((h << 5) + h + s.charCodeAt(i)) | 0; return h; };

/** The two rounds compared, once per pair of texts: the last few pairs are kept, so reopening the view or switching back repeats no work. */
export function comparison(oldText: string, newText: string): Compared {
  const key = `${oldText.length}:${hash(oldText)}|${newText.length}:${hash(newText)}`;
  const hit = cache.get(key);
  if (hit) return hit;
  const made = { id: key, ...diffPlanRounds(oldText, newText) };
  if (cache.size >= 6) cache.delete(cache.keys().next().value!);
  cache.set(key, made);
  return made;
}

/** The view of a pair of rounds, with the person's sent notes of the earlier one placed in the newer text. */
export function changesView(oldText: string, newText: string, against: number, sent: readonly SentNoteRow[]): ChangesView {
  const { id, was, now, diff } = comparison(oldText, newText);
  const notes = [...sent].sort((a, b) => a.created_at - b.created_at).map((note) => ({ note, place: placeEarlierNote(note, was, diff) }));
  return {
    id, was, now, diff, against, notes,
    notedUnits: new Set(notes.flatMap((n) => (n.place.unit === null ? [] : [n.place.unit]))),
    notedGone: new Set(notes.flatMap((n) => (n.place.unit === null && n.place.old !== null ? [n.place.old] : []))),
    hasLost: notes.some((n) => n.place.state === "lost"),
  };
}
