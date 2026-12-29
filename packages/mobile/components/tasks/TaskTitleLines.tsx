import type { TaskItem } from '@codecast/web/store/inboxStore';
import { IssueLink } from './IssueLink';
import { TaskPriorityLine } from './TaskPriorityLine';
import { TrackerFieldRows } from './TrackerFieldRows';

/**
 * What a task screen says under its title, as web's task header leads with
 * them: the issue it mirrors, in its tracker's own logo and opening there
 * (a codecast task of its own has none), the priority it serves, and the
 * tracker's own fields.
 */
export function TaskTitleLines({ task }: { task: TaskItem }) {
  const external = task.external;
  return (
    <>
      {external && <IssueLink variant="row" provider={external.provider} label={external.identifier} url={external.url} />}
      <TaskPriorityLine task={task} />
      {external && <TrackerFieldRows task={task} />}
    </>
  );
}
