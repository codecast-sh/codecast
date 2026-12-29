// A synced task's tracker fields: taskMining.webTrackerFields fed into the `trackerFields` collection, read back
// from the store (issue-sync.md S14). Local-first: the page paints without it, and a failed read leaves the page whole
// (useSyncCollection reads through useQueryNoThrow). Capped like the detail collections (lib/detailRows): the reader
// pins its row while it is mounted.
import { useMemo } from "react";
import { api as _api } from "@codecast/convex/convex/_generated/api";
import { shownTrackerFields, type ShownTrackerField, type TrackerFieldValue } from "@codecast/shared/contracts/trackerFields";
import { useInboxStore } from "../store/inboxStore";
import { cachedAt, pinDetailRows } from "../lib/detailRows";
import { entityIdArgs, useSyncCollection } from "./useSyncCollection";
import { useWatchEffect } from "./useWatchEffect";

const api = _api as any;

export type TrackerFieldsRow = { _id: string; fields: TrackerFieldValue[]; _cachedAt: number };

/** How one task's answer lands: one row under the task's id. A task nobody may open sends none, and holds none. */
export function trackerFieldsFeed(id: string) {
  return {
    select: (data: { _id: string; fields: TrackerFieldValue[] } | null) => {
      const held = useInboxStore.getState().trackerFields?.[id] as TrackerFieldsRow | undefined;
      return data ? [{ _id: id, fields: data.fields, _cachedAt: cachedAt(held, Date.now()) }] : [];
    },
    // The answer is the whole of this task's scope: a held row it lacks leaves the store and the disk, and a later answer that carries it brings it back.
    syncOpts: { pruneAbsentScope: (row: { _id: string }) => row._id === id },
  };
}

const NONE: ShownTrackerField[] = [];

/** The fields to draw for `task`, in its tracker's order; none for a task that is not synced or has none yet. */
export function useTrackerFields(task: { _id?: string; external?: { provider: string } | null } | null | undefined): ShownTrackerField[] {
  const id = task?.external && task._id ? String(task._id) : null;
  const opts = useMemo(() => (id ? trackerFieldsFeed(id) : undefined), [id]);
  useSyncCollection("trackerFields", api.taskMining.webTrackerFields, id ? entityIdArgs("task_id", id) : "skip", opts);
  useWatchEffect(() => (id ? pinDetailRows("trackerFields", [id]) : undefined), [id]);
  const row = useInboxStore((s) => (id ? (s.trackerFields?.[id] as TrackerFieldsRow | undefined) : undefined));
  const provider = task?.external?.provider;
  return useMemo(() => (row ? shownTrackerFields(provider, row.fields) : NONE), [row, provider]);
}
