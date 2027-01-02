import { parseScheduledTask } from "@codecast/shared/contracts";
import { useInboxStore } from "../store/inboxStore";
import { runNowOffered } from "../components/triggerTasks";

/** The trigger a delivery-failed message came from, and whether "Run again" may be offered on it: not while it is running, where a press
 *  would start a second run beside the one under way (the same rule as Run now everywhere: runNowOffered). Both apps read it. */
export function useRerunnableTrigger(message: string) {
  const frame = parseScheduledTask(message);
  // A teammate's trigger is kept apart from your own (foreignTriggers), and a press there starts a second run just the same.
  const status = useInboxStore((st) => (frame?.task_id ? ((st as any).agentTasks?.[frame.task_id] ?? (st as any).foreignTriggers?.[frame.task_id])?.status as string | undefined : undefined));
  return { frame, rerunnable: !status || runNowOffered({ status }) };
}
