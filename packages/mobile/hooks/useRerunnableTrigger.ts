import { parseScheduledTask } from '@codecast/shared/contracts';
import { useInboxStore } from '@codecast/web/store/inboxStore';
import { runNowOffered } from '@codecast/web/components/triggerTasks';

/** The trigger a delivery-failed message came from, and whether "Run again" may be offered on it: not while it is running, where a press
 *  would start a second run beside the one under way (the same rule as Run now everywhere on the phone). */
export function useRerunnableTrigger(message: string) {
  const frame = parseScheduledTask(message);
  const status = useInboxStore((st) => (frame?.task_id ? ((st as any).agentTasks?.[frame.task_id]?.status as string | undefined) : undefined));
  return { frame, rerunnable: !status || runNowOffered({ status }) };
}
