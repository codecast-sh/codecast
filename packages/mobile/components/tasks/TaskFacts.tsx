// What a task screen says about the task under its title: the priority it serves, then, for a synced task, its
// tracker's own fields. One block so the screen file stays one line for both.
import { TaskPriorityLine } from '@/components/tasks/TaskPriorityLine';
import { TrackerFieldRows } from '@/components/tasks/TrackerFieldRows';

type FactsTask = { _id?: string; short_id?: string; plan?: { short_id?: string } | null; external?: { provider: string } | null };

export function TaskFacts({ task }: { task: FactsTask }) {
  return (
    <>
      <TaskPriorityLine task={task} />
      {task.external ? <TrackerFieldRows task={task} /> : null}
    </>
  );
}
