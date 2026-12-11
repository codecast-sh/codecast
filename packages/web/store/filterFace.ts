// The Filter button's face, shared by the desktop rail and the phone: the Show
// settings that widen the list ("Team's sessions"), then every term by name (an
// exclusion as "Not …", a gone label as "Deleted label"), and the mark it
// wears: a lone label that still exists its colour, else the first term's kind.
// Relative imports only: the phone bundles this file.
import type { BucketFilterTerm, ProjectFilterTerm } from "./filterTerms";

export const DELETED_LABEL = "Deleted label";

export type FilterFace = {
  text: string;
  /** The tooltip: what each term does ("Hiding label \"web\""). */
  title: string;
  /** A lone live label's name: the face wears its colour. */
  label?: string;
  /** The first project-axis key, for its kind's glyph; absent with a lone label or none. */
  axisKey?: string;
};

export function filterFace(
  projects: readonly ProjectFilterTerm[],
  labels: readonly BucketFilterTerm[],
  names: { axis: (key: string) => string; noun: (key: string) => string; label: (id: string) => string | undefined },
  shown: readonly string[] = [],
): FilterFace | null {
  const terms = [
    ...projects.map((t) => ({ name: names.axis(t.id), noun: names.noun(t.id), exclude: !!t.exclude })),
    ...labels.map((t) => ({ name: names.label(t.id) ?? DELETED_LABEL, noun: "label", exclude: !!t.exclude })),
  ];
  if (!terms.length && !shown.length) return null;
  const lone = labels.length === 1 && !projects.length && !shown.length ? names.label(labels[0].id) : undefined;
  return {
    text: [...shown, ...terms.map((t) => `${t.exclude ? "Not " : ""}${t.name}`)].join(", "),
    title: [...shown.map((s) => `Showing ${s.toLowerCase()}`), ...terms.map((t) => `${t.exclude ? "Hiding" : "Showing"} ${t.noun} "${t.name}"`)].join(", "),
    ...(lone !== undefined ? { label: lone } : projects.length ? { axisKey: projects[0].id } : {}),
  };
}
