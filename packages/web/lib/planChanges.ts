// What the plan page's Changes view needs beyond the diff itself (docs/architecture/plan-review.md P9): which earlier rounds
// can be compared with, which of the person's sent notes sit on the round compared with, and where each lands. Pure.
import { leadingHeading, stripTitleHeading } from "@codecast/shared/docs";
import { diffPlanRounds, placeEarlierNote, type EarlierNotePlace, type PlanDiff, type PlanUnit } from "./planRoundDiff";

/** The rounds before `round` that this plan has a card for, newest first: the ones the page can offer to compare with. */
export function earlierRounds(rows: Iterable<{ plan_review?: { plan_id: string; round: number } | null } | undefined>, planId: string, round: number): number[] {
  const seen = new Set<number>();
  for (const r of rows) if (r?.plan_review && String(r.plan_review.plan_id) === planId && r.plan_review.round < round) seen.add(r.plan_review.round);
  return [...seen].sort((a, b) => b - a);
}

/** How the docs page reads a plan: it draws the title apart from the blocks, so the blocks are the text without its heading, and the heading is compared whole (a stored title keeps 200 characters, a heading may be longer and may differ only after them). */
export const DOC_PLAN_READING = { prepare: stripTitleHeading, titleOf: (md: string) => leadingHeading(md, Infinity) };

/** A sent note of the person's, as the store holds it (convex plan_notes through planReviewState). */
export type SentNoteRow = { _id: string; plan_id: string; round: number; quote: string; body: string; block_index: number; created_at: number; sent_at: number };

export type PlacedNote = { note: SentNoteRow; place: EarlierNotePlace };

/** A plan's title when the page draws it apart from the blocks (the docs page): the leading heading of each round, which the blocks leave out. */
export type TitleChange = { was: string; now: string };

export type ChangesView = {
  /** Names the pair of texts: a page keyed on it draws fresh when either changes. */
  id: string;
  was: PlanUnit[];
  now: PlanUnit[];
  diff: PlanDiff;
  /** The title, when it changed and the page draws it apart from the blocks. */
  title: TitleChange | null;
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

/** A pair of rounds compared. `counts` and `same` take the title in: a plan whose only change is its title has one change. */
export type Compared = { id: string; was: PlanUnit[]; now: PlanUnit[]; diff: PlanDiff; title: TitleChange | null; counts: PlanDiff["counts"]; same: boolean };

/** Past this many characters in either round the comparison waits for the person's press: opening the page costs nothing extra for a big plan (a 4,000 row table took 0.5 s to compare). */
export const OPEN_COMPARE_CHARS = 30_000;
/** Past this many characters in either round the view says the plan is too large to compare. */
export const MAX_COMPARE_CHARS = 300_000;

/** A sent note is looked for across every block of the earlier round (about 25 ms a note at 2,000 blocks). Past this many notes times blocks the rest are looked for on their own block only. */
export const PLACE_WORK_BUDGET = 40_000;

/** How many pairs were really compared (not read back from the cache): tests assert on the work done, never on milliseconds. */
export const comparisonStats = { runs: 0 };

const cache = new Map<string, Compared>();
const hash = (s: string): number => { let h = 5381; for (let i = 0; i < s.length; i++) h = ((h << 5) + h + s.charCodeAt(i)) | 0; return h; };

/** The two rounds compared, once per pair of texts: the last few pairs are kept, so reopening the view or switching back repeats no work. */
export function comparison(oldText: string, newText: string, title: TitleChange | null = null): Compared {
  const key = `${oldText.length}:${hash(oldText)}|${newText.length}:${hash(newText)}|${title ? `${title.was.length}:${hash(`${title.was}\u0000${title.now}`)}` : ""}`;
  const hit = cache.get(key);
  if (hit) return hit;
  comparisonStats.runs++;
  const { was, now, diff } = diffPlanRounds(oldText, newText);
  const counts = { ...diff.counts, changed: diff.counts.changed + (title ? 1 : 0) };
  const made: Compared = { id: key, was, now, diff, title, counts, same: diff.same && !title };
  if (cache.size >= 6) cache.delete(cache.keys().next().value!);
  cache.set(key, made);
  return made;
}

/** The view of a pair of rounds, with the person's sent notes of the earlier one placed in the newer text. */
export function changesView(oldText: string, newText: string, against: number, sent: readonly SentNoteRow[], title: TitleChange | null = null): ChangesView {
  const { id, was, now, diff } = comparison(oldText, newText, title);
  const afford = Math.max(1, Math.floor(PLACE_WORK_BUDGET / Math.max(1, was.length)));
  const notes = [...sent].sort((a, b) => a.created_at - b.created_at).map((note, i) => ({ note, place: placeEarlierNote(note, was, diff, i >= afford) }));
  return {
    id, was, now, diff, title, against, notes,
    notedUnits: new Set(notes.flatMap((n) => (n.place.unit === null ? [] : [n.place.unit]))),
    notedGone: new Set(notes.flatMap((n) => (n.place.unit === null && n.place.old !== null ? [n.place.old] : []))),
    hasLost: notes.some((n) => n.place.state === "lost"),
  };
}
