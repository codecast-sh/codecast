import { useInboxStore, chipBucketFilters, chipProjectFilters } from "./inboxStore";
import { endClickIntent } from "../lib/openIntent";

// ONE gesture table for every term of the filter, a label or any project-axis
// kind, on every surface that names one (the Filter menu, a session card):
// - a plain click makes that term the WHOLE filter, both axes; clicking the
//   term that already is the whole filter clears it;
// - ⌥/Alt makes "everything but this" the whole filter, and ⌥-clicking that
//   same exclusion clears it;
// - ⇧ toggles the term in or out of the filter, keeping every other term on
//   both axes (⇧⌥ toggles it as an exclusion).
function clickTerm(
  axis: "label" | "project",
  id: string,
  alt: boolean | undefined,
  shift: boolean | undefined,
  set: (id: string | null, exclude?: boolean) => void,
  toggle: (id: string, exclude: boolean) => void,
) {
  // ⇧ and ⌥ are this gesture's own, so a click armed as a new pane
  // (lib/openIntent) is disarmed: a focus move the filter causes (off a
  // session it just hid) navigates in place, never into a pane.
  endClickIntent();
  if (shift) {
    toggle(id, !!alt);
    return;
  }
  const store = useInboxStore.getState();
  const own = axis === "label" ? chipBucketFilters(store) : chipProjectFilters(store);
  const other = axis === "label" ? chipProjectFilters(store) : chipBucketFilters(store);
  const sole = other.length === 0 && own.length === 1 && own[0].id === id;
  if (alt) {
    if (sole && own[0].exclude) set(null);
    else set(id, true);
  } else {
    set(sole ? null : id);
  }
}

export function clickBucketChip(bucketId: string, alt?: boolean, shift?: boolean) {
  const store = useInboxStore.getState();
  clickTerm("label", bucketId, alt, shift,
    (id, exclude) => store.setActiveBucketFilter(id, exclude),
    (id, exclude) => store.toggleBucketFilterTerm(id, exclude));
}

export function clickProjectChip(name: string, path: string | null, alt?: boolean, shift?: boolean) {
  const store = useInboxStore.getState();
  clickTerm("project", name, alt, shift,
    (id, exclude) => store.setActiveProjectFilter(id, id ? path : null, exclude),
    (id, exclude) => store.toggleProjectFilterTerm(id, path, exclude));
}
