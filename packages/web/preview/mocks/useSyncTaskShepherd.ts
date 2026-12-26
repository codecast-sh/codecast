// Preview stand-in for hooks/useSyncTaskShepherd: no feeder (nothing to ask), the real reader over the real store.
import { useInboxStore } from "../../store/inboxStore";

export const useSyncTaskShepherd = () => ({ ready: true });
export const useTaskShepherd = (taskId: string | null | undefined) =>
  useInboxStore((s) => (taskId ? (s as any).taskShepherds?.[taskId] : undefined));
