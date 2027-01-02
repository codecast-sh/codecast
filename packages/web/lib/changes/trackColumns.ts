// The changes page's Track as data (docs/architecture/changes.md CH13): the list's own rows, placed by how far each has
// got on its way to live, what waits on someone first in each. Read from the groups the list draws, so both views count
// the same changes. Pure.
import type { RepoChange } from "../../hooks/useChangesOf";
import type { ChangeListGroupId } from "./listGroups";
import { placeOfChange, type ChangePlace } from "./stand";

export type TrackColumn = { id: ChangePlace; label: string; changes: RepoChange[]; /** How many of them wait on someone. */ stuck: number };

const COLUMNS: ReadonlyArray<{ id: ChangePlace; label: string }> = [
  { id: "work", label: "Work" },
  { id: "check", label: "Check" },
  { id: "land", label: "Land" },
  { id: "deploy", label: "Going live" },
];

/** Every column left to right. Work is left out while nothing is in it: a change there has not set off. */
export function trackColumns(groups: ReadonlyArray<{ id: ChangeListGroupId; changes: ReadonlyArray<RepoChange> }>): TrackColumn[] {
  const of = (id: ChangeListGroupId) => groups.find((g) => g.id === id)?.changes ?? [];
  const stuck = of("you");
  return COLUMNS.flatMap(({ id, label }) => {
    const held = stuck.filter((c) => placeOfChange(c) === id);
    const changes = [...held, ...of(id)];
    return changes.length || id !== "work" ? [{ id, label, changes, stuck: held.length }] : [];
  });
}
