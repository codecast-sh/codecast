"use client";

// A task's shepherd has no row to ride on when its session is not among the sessions the page names: a teammate's that
// the viewer cannot open, or one the CLI named that the task is not linked to. Then, and only then, a short line stays:
// the mark, and the session's name when the viewer may see it. Every other case is the mark on the session's own row
// (components/tasks/ShepherdMark).

import { useSyncTaskShepherd, useTaskShepherd } from "../../hooks/useSyncTaskShepherd";
import { shepherdLookOf } from "../../lib/taskShepherdLook";
import { EntityIdPill } from "../EntityIdPill";
import { ShepherdMark } from "./ShepherdMark";

type TaskLike = { _id: string; short_id?: string };

/** `shown`: the ids of the sessions the page names as rows. Also mounts the feeder that keeps the line in the store. */
export function TaskShepherdLine({ task, shown }: { task: TaskLike; shown: readonly string[] }) {
  useSyncTaskShepherd(task.short_id ?? task._id);
  const line = useTaskShepherd(task._id);
  if (!line || !shepherdLookOf(line) || (line.session && shown.some((id) => String(id) === String(line.session!.id)))) return null;
  return (
    <div data-shepherd-line className="mb-4 flex items-center gap-1.5 min-w-0 text-meta">
      <ShepherdMark taskId={task._id} line={line} />
      {line.session && <span className="min-w-0 max-w-[16rem] truncate"><EntityIdPill type="session" id={line.session.id} fallback={line.session.title} /></span>}
    </div>
  );
}
