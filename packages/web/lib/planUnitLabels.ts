// What kind of change a block has when its words do not say, in a word or two (docs/architecture/plan-review.md P9): the view
// puts these on a changed block, beside its marked words or instead of them. Pure.
import { FACET_ORDER, type FacetName, type PlanUnit } from "./planUnits";
import type { ChangeLabel, ChangeLabelName } from "./planRoundDiff";

const FACET_LABEL: Record<FacetName, ChangeLabelName> = {
  link: "Link", image: "Image", checkbox: "Checkbox", format: "Formatting", break: "Line break", language: "Language", list: "List type",
  numbering: "Numbering", nesting: "Nesting", alignment: "Alignment", footnote: "Footnote", html: "HTML",
};

/** Facets whose old and new value is short and useful to read (a link's target, a code language): the entries that left and the ones that came. */
const READABLE = new Set<FacetName>(["link", "image", "language", "html", "footnote"]);
const SHOWN_MAX = 80;

/** A facet entry as a reader wants it: a link's or image's entry is "text→target", and only the target is the news. */
const shown = (entry: string): string => {
  const at = entry.indexOf("\u2192");
  const value = at >= 0 ? entry.slice(at + 1) : entry;
  return value.length > SHOWN_MAX ? `${value.slice(0, SHOWN_MAX - 1)}\u2026` : value;
};

const entries = (v: string | undefined) => (v ? v.split("\n") : []);

function readable(name: FacetName, was: string | undefined, now: string | undefined): Pick<ChangeLabel, "was" | "now"> {
  if (!READABLE.has(name)) return {};
  const a = entries(was);
  const b = entries(now);
  const gone = a.find((e) => !b.includes(e));
  const came = b.find((e) => !a.includes(e));
  return { ...(gone !== undefined ? { was: shown(gone) } : {}), ...(came !== undefined ? { now: shown(came) } : {}) };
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
 * a code block's layout. `marked` says the changed words are marked on the page. A block with no marked word and no named reason
 * was rewritten past what the view compares word by word ("Rewritten"), or differs in a way no label names ("Other").
 */
export function unitLabels(was: PlanUnit, now: PlanUnit, marked: boolean): ChangeLabel[] {
  const labels: ChangeLabel[] = [];
  if (was.kind !== now.kind) labels.push({ name: "Type" });
  else if (was.level !== now.level) labels.push({ name: "Level", ...(was.level ? { was: `H${was.level}` } : {}), ...(now.level ? { now: `H${now.level}` } : {}) });
  for (const name of FACET_ORDER) {
    if ((was.facets[name] ?? "") !== (now.facets[name] ?? "")) labels.push({ name: FACET_LABEL[name], ...readable(name, was.facets[name], now.facets[name]) });
  }
  if (was.kind === "code" && now.kind === "code") {
    const found = layout(was.raw ?? "", now.raw ?? "", was.text === now.text);
    if (found) labels.push({ name: found });
  }
  if (!labels.length && !marked) labels.push({ name: was.text === now.text ? "Other" : "Rewritten" });
  return labels;
}
