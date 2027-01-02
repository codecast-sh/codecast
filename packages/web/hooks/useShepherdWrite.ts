// A write on a task's shepherd that the server may refuse (a teammate already has it, it is not the person's to press).
// The painted row is put back as it was and the reason shown.
import { useCallback } from "react";
import { toast } from "sonner";
import { useInboxStore } from "../store/inboxStore";
import { isRefusedDispatchError } from "../store/mutativeMiddleware";

/** The server's refusal without the transport's wrapping: "A teammate already shepherds ct-1: they turn it off first". */
export const refusalText = (error: unknown): string => String((error as Error)?.message ?? error).replace(/^[\s\S]*Uncaught Error:\s*/, "").replace(/\s+at\s+handler[\s\S]*$/, "").trim();

export function useShepherdWrite(taskId: string): (run: () => Promise<unknown>) => void {
  const restore = useInboxStore((s) => s.restoreTaskShepherd);
  return useCallback((run) => {
    const before = (useInboxStore.getState() as any).taskShepherds?.[taskId];
    run().catch((error: unknown) => {
      if (!isRefusedDispatchError(error)) return;
      restore(taskId, before);
      toast.error(refusalText(error));
    });
  }, [taskId, restore]);
}
