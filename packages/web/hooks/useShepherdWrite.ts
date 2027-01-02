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
    const rowNow = () => (useInboxStore.getState() as any).taskShepherds?.[taskId];
    const before = rowNow();
    const landing = run();
    const painted = rowNow();
    // Put the row back only while it is still the one this press painted: a newer row from the server is not ours to undo.
    const putBack = () => { if (rowNow() === painted) restore(taskId, before); };
    landing.then((answer) => {
      // A press the server found nothing for ("told" 0: already sent, or the comment is gone) is no change at all.
      if ((answer as { told?: number } | null | undefined)?.told === 0) putBack();
    }, (error: unknown) => {
      if (!isRefusedDispatchError(error)) return;
      putBack();
      toast.error(refusalText(error));
    });
  }, [taskId, restore]);
}
