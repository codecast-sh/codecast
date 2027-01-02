// What a deploy carried, by the change it is about (docs/architecture/changes.md CH9). A leaf.
import type { Id } from "../_generated/dataModel";
import type { LinkReader } from "./access";
import { sameWork } from "./changeKey";

type IdLike = string | null | undefined;
type Carried = { change_id?: IdLike; task_id?: IdLike; run_id?: IdLike };

/** Whether these carries hold that work already (sameWork). */
export const holdsCarried = (held: ReadonlyArray<Carried>, c: Carried): boolean => held.some((h) => sameWork(h, c));

/** The tasks a deploy carried, each once: a change with no task has none to name. */
export const carriedTasks = (carries: ReadonlyArray<{ task_id?: Id<"tasks"> }>): Id<"tasks">[] =>
  [...new Set(carries.flatMap((c) => (c.task_id ? [c.task_id] : [])))];

/** The ids a carry stores, from a merge's or a contract row's plain strings. */
export const carriedIds = (c: { change_id?: string; task_id?: string }) => ({
  ...(c.change_id ? { change_id: c.change_id as Id<"code_changes"> } : {}),
  ...(c.task_id ? { task_id: c.task_id as Id<"tasks"> } : {}),
});

/** Carried rows with their tasks' names. A task this reader may not read is not named, not even by its id. */
export const withTaskNames = <T extends { task_id?: string }>(links: LinkReader, rows: ReadonlyArray<T>) =>
  Promise.all(rows.map(async ({ task_id, ...rest }) => {
    const task: any = task_id ? await links.row("tasks", task_id) : null;
    return { ...rest, ...(task ? { task_id } : {}), task_short_id: task?.short_id ?? null, task_title: task?.title ?? null };
  }));
