import { toast } from "sonner";
import { useInboxStore } from "../store/inboxStore";
import { serverErrorText } from "./errorCause";

/** The viewer's phone opens this session the next time Codecast comes to the front there. */
export function handOffSessionToPhone(id: string): void {
  toast.success("Opens on your phone next time you open Codecast there");
  useInboxStore.getState().handOffToPhone(id).catch((e: unknown) => toast.error(serverErrorText(e)));
}
