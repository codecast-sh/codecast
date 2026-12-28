import { Smartphone } from "lucide-react";
import { toast } from "sonner";
import { CtxItem } from "../ui/context-menu";
import { useInboxStore } from "../../store/inboxStore";
import { serverErrorText } from "../../lib/errorCause";

/** The viewer's phone opens this session the next time Codecast comes to the front there. */
export function handOffSessionToPhone(id: string): void {
  toast.success("Opens on your phone next time you open Codecast there");
  useInboxStore.getState().handOffToPhone(id).catch((e: unknown) => toast.error(serverErrorText(e)));
}

/** Handoff to Device: the viewer's phone opens this session the next time Codecast comes to the front there. */
export function HandoffToDeviceItem({ id }: { id: string }) {
  return (
    <CtxItem
      icon={Smartphone}
      onSelect={() => handOffSessionToPhone(id)}
    >
      Handoff to Device
    </CtxItem>
  );
}
