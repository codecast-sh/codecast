// A task's Shepherd line (docs/architecture/task-shepherd.md): the one object taskShepherd.forTask computes for a task,
// stored under the task's Convex id so the page paints it from cache on the next visit. The feeder returns readiness
// only; the line reads the store (useTaskShepherd).
import { useMemo } from "react";
import { api as _api } from "@codecast/convex/convex/_generated/api";
import { useInboxStore } from "../store/inboxStore";
import { useSyncCollection } from "./useSyncCollection";

const api = _api as any;

export type TaskShepherdLineRow = {
  _id: string;
  task_id: string;
  enabled: boolean;
  /** The viewer turned it on. A teammate who cannot open the session gets `enabled` and `mine: false` and nothing more. */
  mine: boolean;
  off_reason?: string;
  state?: "off" | "idle" | "waiting" | "sent" | "told" | "limited" | "paused";
  waiting?: number;
  limited_until?: number;
  per_hour?: number;
  last_wake_at?: number;
  last_wake_reason?: string;
  wake_count?: number;
  /** What may not wake the session and waits for the next message, or the person's press: who, where, what they did. */
  kept?: Array<{ who?: string; where: string; what: string }>;
  /** The session's trigger (the person's own shepherd only): the Resume press names it. */
  trigger_id?: string;
  session?: { id: string; short_id?: string; title?: string };
};

const selectRow = (row: any) => (row?._id ? [row] : []);

/** Feeder: one task's line. Accepts the Convex id or the short id; the row lands under the Convex id either way. */
export function useSyncTaskShepherd(taskRef: string | null | undefined) {
  return useSyncCollection("taskShepherds", api.taskShepherd.forTask, taskRef ? { task_id: taskRef } : "skip", useMemo(() => ({ select: selectRow }), []));
}

/** Reader: the line of a task by its Convex id. */
export function useTaskShepherd(taskId: string | null | undefined): TaskShepherdLineRow | undefined {
  return useInboxStore((s) => (taskId ? ((s as any).taskShepherds?.[taskId] as TaskShepherdLineRow | undefined) : undefined));
}
