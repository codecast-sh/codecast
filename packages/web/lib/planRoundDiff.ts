// What changed between two rounds of a plan, block by block (docs/architecture/plan-review.md P9).
//
// A plan is read as its quote units: the same pieces the page numbers its notes by (lib/quoteUnits): each top-level block, a
// list as one unit per item, a table as one block. The rounds are compared
// as the person reads them (markers dropped, whitespace squashed), unit against unit, and the units of the newer round
// come out as unchanged, new, or changed with the changed words named. A unit the newer round no longer has is a
// removed one, kept with the place it sat. Pure: no DOM, no store. Bounded: a plan that is one big rewrite, or a unit
// too long to compare word by word, degrades to whole-unit marks instead of costing seconds.
import { diffWordsWithSpace } from "diff";
import { fromMarkdown } from "mdast-util-from-markdown";
import { gfm } from "micromark-extension-gfm";
import { gfmFromMarkdown } from "mdast-util-gfm";
import type { Nodes, Root } from "mdast";
import { proseSimilarity, resolveProseAnchor } from "@codecast/shared/comments";

export type PlanUnitKind = "para" | "heading" | "item" | "table" | "code" | "quote" | "rule" | "block";
export type PlanUnit = { kind: PlanUnitKind; /** The unit's words as a reader sees them, whitespace squashed. */ text: string; /** A heading's depth. */ level?: number };

const squash = (s: string) => s.replace(/\s+/g, " ").trim();

/** The words of a node the way the page shows them: markers dropped, an image holds no words, a block child sits apart from its neighbour. */
function words(node: Nodes): string {
  switch (node.type) {
    case "text":
    case "inlineCode":
    case "code":
      return node.value;
    case "break":
      return " ";
    case "image":
    case "html":
    case "footnoteReference":
    case "definition":
    case "footnoteDefinition":
      return "";
    case "tableRow":
      return node.children.map((cell) => squash(words(cell))).join(" | ");
    case "paragraph":
    case "heading":
    case "emphasis":
    case "strong":
    case "delete":
    case "link":
    case "linkReference":
    case "tableCell":
      return (node.children as Nodes[]).map(words).join("");
    default:
      return "children" in node ? (node.children as Nodes[]).map(words).join(" ") : "";
  }
}

let parsed: { text: string; tree: Root } | null = null;
const parse = (md: string): Root => {
  if (parsed?.text === md) return parsed.tree;
  const tree = fromMarkdown(md, { extensions: [gfm()], mdastExtensions: [gfmFromMarkdown()] });
  parsed = { text: md, tree };
  return tree;
};

/**
 * The quote units of a plan's markdown, in the order the page draws them (lib/quoteUnits): a table is ONE unit here because the
 * page's table component wraps it in a scroller div (lib/markdownComponents), so lib/quoteUnits sees a block, not a TABLE with
 * rows. The phone splits a table into rows; the mounted test fails if the page ever does too, so the two cannot drift unseen.
 */
export function planUnits(md: string): PlanUnit[] {
  const units: PlanUnit[] = [];
  for (const node of parse(md).children as Nodes[]) {
    if (node.type === "definition" || node.type === "footnoteDefinition") continue;
    if (node.type === "list") {
      for (const item of node.children) units.push({ kind: "item", text: squash(words(item)) });
    } else if (node.type === "table") units.push({ kind: "table", text: squash(words(node)) });
    else if (node.type === "heading") units.push({ kind: "heading", level: node.depth, text: squash(words(node)) });
    else if (node.type === "paragraph") units.push({ kind: "para", text: squash(words(node)) });
    else if (node.type === "code") units.push({ kind: "code", text: squash(node.value) });
    else if (node.type === "blockquote") units.push({ kind: "quote", text: squash(words(node)) });
    else if (node.type === "thematicBreak") units.push({ kind: "rule", text: "" });
    else units.push({ kind: "block", text: squash(words(node)) });
  }
  return units;
}

/** One changed stretch inside a changed unit, in the new unit's text: `was` is what it said before ("" for new words). A stretch with `start === end` marks words that are gone. */
export type WordMark = { start: number; end: number; was: string };

export type UnitDiff = { mark: "same" | "added" | "changed"; /** The unit's place in the earlier round, for a changed one. */ was?: number; words?: WordMark[] };

export type PlanDiff = {
  /** One entry per unit of the newer round. */
  units: UnitDiff[];
  /** Units of the earlier round the newer one lacks, each with the unit of the newer round it sat before (`units.length` for the end). */
  removed: Array<{ before: number; old: number }>;
  /** Where each unit of the earlier round is now: its index in the newer round, or null when it is gone. */
  oldToNew: Array<number | null>;
  counts: { added: number; changed: number; removed: number };
  /** The two rounds say the same, unit for unit. */
  same: boolean;
  /** The comparison gave up on telling units apart (too many edits): every unit of the newer round reads as new. */
  coarse: boolean;
};

const key = (u: PlanUnit) => `${u.kind}${u.level ?? ""}\u0000${u.text}`;

/** Most edits the unit alignment looks for before it reads two rounds as a rewrite. */
const MAX_UNIT_EDITS = 1500;
/** A unit longer than this, on either side, is marked changed as a whole. */
const MAX_WORD_DIFF_CHARS = 4000;
/** All the word comparison one pair of rounds may do. */
const MAX_WORD_DIFF_TOTAL = 200_000;
const MAX_WORD_EDITS = 400;
/** How alike two units must be to read as one edited unit. */
const PAIR_THRESHOLD = 0.5;
/** How many old units a new one is held against, and how many comparisons one pair of rounds may make. */
const PAIR_WINDOW = 40;
const MAX_PAIR_CHECKS = 100_000;


type Run = { kind: "same" | "gone" | "fresh"; count: number };

/**
 * The shortest edit script between two lists of unit keys (Myers, on integers), or null when it takes more than `maxD` edits.
 * The `diff` package's array diff allocates an object per step and took 30 seconds on a 4,000 unit rewrite; this is the same
 * algorithm on typed arrays, bounded by `maxD` in time (N·D) and memory (D²).
 */
function alignUnits(a: readonly string[], b: readonly string[], maxD: number): Run[] | null {
  const ids = new Map<string, number>();
  const id = (k: string) => { let v = ids.get(k); if (v === undefined) { v = ids.size; ids.set(k, v); } return v; };
  const x = Int32Array.from(a, id);
  const y = Int32Array.from(b, id);
  const n = x.length;
  const m = y.length;
  const max = Math.min(n + m, maxD);
  const trace: Int32Array[] = [];
  let v = new Int32Array(2 * max + 3);
  const off = max + 1;
  let done = -1;
  for (let d = 0; d <= max && done < 0; d++) {
    trace.push(v.slice());
    for (let k = -d; k <= d; k += 2) {
      let px = k === -d || (k !== d && v[off + k - 1] < v[off + k + 1]) ? v[off + k + 1] : v[off + k - 1] + 1;
      let py = px - k;
      while (px < n && py < m && x[px] === y[py]) { px++; py++; }
      v[off + k] = px;
      if (px >= n && py >= m) { done = d; break; }
    }
  }
  if (done < 0) return null;
  // Walk back through the trace: each round d came from a down move (a new unit) or a right move (a gone one), then a diagonal of same units.
  const steps: Array<"same" | "gone" | "fresh"> = [];
  let px = n;
  let py = m;
  for (let d = done; d > 0; d--) {
    const vd = trace[d];
    const k = px - py;
    const pk = k === -d || (k !== d && vd[off + k - 1] < vd[off + k + 1]) ? k + 1 : k - 1;
    const sx = vd[off + pk];
    const sy = sx - pk;
    while (px > sx && py > sy) { steps.push("same"); px--; py--; }
    if (px === sx) { steps.push("fresh"); py--; } else { steps.push("gone"); px--; }
  }
  while (px > 0 && py > 0) { steps.push("same"); px--; py--; }
  const runs: Run[] = [];
  for (let i = steps.length - 1; i >= 0; i--) {
    const last = runs[runs.length - 1];
    if (last && last.kind === steps[i]) last.count++;
    else runs.push({ kind: steps[i], count: 1 });
  }
  return runs;
}

/** Words of an edited unit marked in the newer text. Null when the units are too long to compare word by word. */
function wordMarks(was: string, now: string, budget: { left: number }): WordMark[] | null {
  if (was === now) return [];
  if (was.length > MAX_WORD_DIFF_CHARS || now.length > MAX_WORD_DIFF_CHARS || budget.left < was.length + now.length) return null;
  budget.left -= was.length + now.length;
  const parts = diffWordsWithSpace(was, now, { maxEditLength: MAX_WORD_EDITS });
  if (!parts) return null;
  const marks: WordMark[] = [];
  let at = 0;
  let gone = "";
  for (const p of parts) {
    if (p.removed) { gone += p.value; continue; }
    if (p.added) {
      marks.push({ start: at, end: at + p.value.length, was: gone });
      gone = "";
      at += p.value.length;
      continue;
    }
    if (gone) { marks.push({ start: at, end: at, was: gone }); gone = ""; }
    at += p.value.length;
  }
  if (gone) marks.push({ start: at, end: at, was: gone });
  return marks;
}

/** Compare two rounds of a plan. Each round is its markdown. */
export function diffPlanRounds(oldMd: string, newMd: string): { was: PlanUnit[]; now: PlanUnit[]; diff: PlanDiff } {
  const was = planUnits(oldMd);
  const now = planUnits(newMd);
  const units: UnitDiff[] = now.map(() => ({ mark: "same" }));
  const removed: PlanDiff["removed"] = [];
  const oldToNew: Array<number | null> = was.map(() => null);
  const budget = { left: MAX_WORD_DIFF_TOTAL };
  const pairs = { left: MAX_PAIR_CHECKS };
  let coarse = false;

  // The common head and tail are the same units: only the middle is aligned.
  let head = 0;
  while (head < was.length && head < now.length && key(was[head]) === key(now[head])) head++;
  let tail = 0;
  while (tail < was.length - head && tail < now.length - head && key(was[was.length - 1 - tail]) === key(now[now.length - 1 - tail])) tail++;
  for (let i = 0; i < head; i++) oldToNew[i] = i;
  for (let i = 0; i < tail; i++) oldToNew[was.length - 1 - i] = now.length - 1 - i;

  const wasMid = was.slice(head, was.length - tail).map(key);
  const nowMid = now.slice(head, now.length - tail).map(key);
  // Past the edit limit the two rounds are a rewrite: everything old is gone and everything new is new.
  const runs = (wasMid.length || nowMid.length ? alignUnits(wasMid, nowMid, MAX_UNIT_EDITS) : []) ?? ((coarse = true), [{ kind: "gone" as const, count: wasMid.length }, { kind: "fresh" as const, count: nowMid.length }]);

  let o = head;
  let n = head;
  const flush = (gone: number[], fresh: number[]) => {
    // Pair the edited units in order: a new unit takes the first unpaired old one that reads as it, the rest are new or gone.
    let from = 0;
    for (const ni of fresh) {
      let best = -1;
      let bestScore = PAIR_THRESHOLD;
      for (let g = from; g < Math.min(gone.length, from + PAIR_WINDOW) && pairs.left > 0; g++) {
        pairs.left--;
        const score = proseSimilarity(was[gone[g]].text, now[ni].text);
        if (score >= bestScore) { best = g; bestScore = score; if (score === 1) break; }
      }
      if (best < 0) { units[ni] = { mark: "added" }; continue; }
      for (let g = from; g < best; g++) removed.push({ before: ni, old: gone[g] });
      from = best + 1;
      const oi = gone[best];
      oldToNew[oi] = ni;
      units[ni] = { mark: "changed", was: oi, ...(was[oi].kind === now[ni].kind && was[oi].level === now[ni].level ? (() => { const w = wordMarks(was[oi].text, now[ni].text, budget); return w ? { words: w } : {}; })() : {}) };
    }
    const after = fresh.length ? fresh[fresh.length - 1] + 1 : n;
    for (let g = from; g < gone.length; g++) removed.push({ before: after, old: gone[g] });
  };

  let gone: number[] = [];
  let fresh: number[] = [];
  for (const run of runs) {
    if (run.kind === "gone") { for (let i = 0; i < run.count; i++) gone.push(o++); continue; }
    if (run.kind === "fresh") { for (let i = 0; i < run.count; i++) fresh.push(n++); continue; }
    flush(gone, fresh);
    gone = [];
    fresh = [];
    for (let i = 0; i < run.count; i++) { oldToNew[o] = n; o++; n++; }
  }
  flush(gone, fresh);

  const counts = { added: units.filter((u) => u.mark === "added").length, changed: units.filter((u) => u.mark === "changed").length, removed: removed.length };
  return { was, now, diff: { units, removed: removed.sort((a, b) => a.before - b.before || a.old - b.old), oldToNew, counts, same: !counts.added && !counts.changed && !counts.removed, coarse } };
}

/** What one of the person's sent notes of the earlier round looks like in the newer text. "changed": its block's words differ now, or the block is gone. "untouched": the block reads the same. "lost": the block could not be found in the earlier text. A statement about words only, never about whether the note was acted on. */
export type EarlierNoteState = "changed" | "untouched" | "lost";

export type EarlierNotePlace = { state: EarlierNoteState; /** The block now: its index in the newer round, or null when it is gone. */ unit: number | null; /** For a block that is gone: the unit of the earlier round it was. */ old: number | null };

/** Where a sent note of the earlier round stands in the newer one. `quote` and `index` are what the note carried (the quote and the block index of its round); an overview comment (index -1) has no block and is not placed. */
export function placeEarlierNote(note: { quote: string; block_index: number }, was: readonly PlanUnit[], diff: PlanDiff): EarlierNotePlace {
  if (note.block_index < 0) return { state: "lost", unit: null, old: null };
  const texts = was.map((u) => u.text);
  const at = resolveProseAnchor({ text: note.quote || texts[note.block_index] || "", index: note.block_index }, texts);
  if (at.state === "outdated" || at.state === "ambiguous" || at.index == null) return { state: "lost", unit: null, old: null };
  const unit = diff.oldToNew[at.index] ?? null;
  if (unit === null) return { state: "changed", unit: null, old: at.index };
  return { state: diff.units[unit].mark === "same" ? "untouched" : "changed", unit, old: at.index };
}
