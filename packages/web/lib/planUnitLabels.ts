// What kind of change a block has when its words do not say, in a word or two (docs/architecture/plan-review.md P9): the view
// puts these on a changed block, beside its marked words or instead of them. Pure.
import { FACET_ORDER, HIDDEN, type FacetName, type PlanUnit } from "./planUnits";
import type { ChangeLabel, ChangeLabelName } from "./planRoundDiff";

const FACET_LABEL: Record<FacetName, ChangeLabelName> = {
  link: "Link", image: "Image", checkbox: "Checkbox", format: "Formatting", break: "Line break", language: "Language", list: "List type",
  numbering: "Numbering", nesting: "Nesting", alignment: "Alignment", footnote: "Footnote", html: "HTML",
};

/** Facets whose old and new value is short and useful to read (a link's target, a code language): the entries that left and the ones that came. */
const READABLE = new Set<FacetName>(["link", "image", "language", "html", "footnote"]);
const SHOWN_MAX = 80;

/** At most this many old and new values of one kind are written out on a block; the label counts the rest. */
const MOST_VALUES = 3;

const cut = (value: string) => (value.length > SHOWN_MAX ? `${value.slice(0, SHOWN_MAX - 1)}\u2026` : value);
/** A facet entry is "text\u2192target" for a link or an image. The target is the news, or the text where the target stayed. */
const sides = (entry: string): [string, string] => {
  const seen = entry.split(HIDDEN)[0];
  const at = seen.lastIndexOf("\u2192");
  return at >= 0 ? [seen.slice(0, at), seen.slice(at + 1)] : ["", seen];
};

const entries = (v: string | undefined) => (v ? v.split("\n") : []);

/** The entries of `a` that `b` lacks, counting repeats. */
function lacking(a: readonly string[], b: readonly string[]): string[] {
  const left = new Map<string, number>();
  for (const e of b) left.set(e, (left.get(e) ?? 0) + 1);
  return a.filter((e) => { const n = left.get(e) ?? 0; if (n) left.set(e, n - 1); return !n; });
}

/** The labels of one facet that differs: one for each value that changed where the values are worth reading, else its name alone. */
function facetLabels(name: FacetName, was: string | undefined, now: string | undefined): ChangeLabel[] {
  const label = FACET_LABEL[name];
  if (!READABLE.has(name)) return [{ name: label }];
  const gone = lacking(entries(was), entries(now));
  const came = lacking(entries(now), entries(was));
  const all: ChangeLabel[] = [];
  for (let i = 0; i < Math.max(gone.length, came.length); i++) {
    const a = gone[i] === undefined ? undefined : sides(gone[i]);
    const b = came[i] === undefined ? undefined : sides(came[i]);
    const at = a && b && a[1] === b[1] ? 0 : 1;
    const [w, n] = [a && cut(a[at]), b && cut(b[at])];
    all.push({ name: label, ...(w && w !== n ? { was: w } : {}), ...(n && w !== n ? { now: n } : {}) });
  }
  if (all.length <= MOST_VALUES) return all.length ? all : [{ name: label }];
  return [...all.slice(0, MOST_VALUES), { name: label, more: all.length - MOST_VALUES }];
}

/** A code block's lines and indentation, which its words (whitespace squashed) do not show. */
function layout(was: string, now: string, sameWords: boolean): ChangeLabelName | null {
  if (was === now) return null;
  const a = was.split("\n");
  const b = now.split("\n");
  if (a.length !== b.length) return "Lines";
  const indent = (l: string) => (l.match(/^\s*/) as RegExpMatchArray)[0];
  if (a.some((l, i) => l.trim() && b[i].trim() && indent(l) !== indent(b[i]))) return "Indentation";
  return sameWords ? "Whitespace" : null;
}

/**
 * What differs between a unit and the one it became, other than its words: the kinds of block, a heading's depth, every facet, and
 * a code block's layout, and for equal words where each of those sits. `marked` says the changed words are marked on the page. A block with no marked word and no named reason
 * was rewritten past what the view compares word by word ("Rewritten"), or has the same words drawn another way ("Formatting").
 */
export function unitLabels(was: PlanUnit, now: PlanUnit, marked: boolean): ChangeLabel[] {
  const labels: ChangeLabel[] = [];
  if (was.kind !== now.kind) labels.push({ name: "Type" });
  else if (was.level !== now.level) labels.push({ name: "Level", ...(was.level ? { was: `H${was.level}` } : {}), ...(now.level ? { now: `H${now.level}` } : {}) });
  for (const name of FACET_ORDER) {
    if ((was.facets[name] ?? "") !== (now.facets[name] ?? "")) labels.push(...facetLabels(name, was.facets[name], now.facets[name]));
  }
  const a = was.codes ?? [];
  const b = now.codes ?? [];
  const found = new Set(a.length === b.length ? a.map((code, i) => layout(code, b[i], code.replace(/\s+/g, " ").trim() === b[i].replace(/\s+/g, " ").trim())) : []);
  for (const name of found) if (name) labels.push({ name });
  // The same words carrying the same things, in other places: bold on another word, a break further on, a list nested elsewhere.
  if (was.text === now.text && was.kind === now.kind) {
    for (const name of FACET_ORDER) {
      if (was.facets[name] && was.facets[name] === now.facets[name] && was.places[name] !== now.places[name]) labels.push({ name: FACET_LABEL[name] });
    }
    if (was.places.layout !== now.places.layout) labels.push({ name: "Layout" });
  }
  if (!labels.length && !marked) labels.push({ name: was.text === now.text ? "Formatting" : "Rewritten" });
  return labels;
}
