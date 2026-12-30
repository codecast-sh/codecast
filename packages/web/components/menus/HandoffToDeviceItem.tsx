import { Smartphone } from "lucide-react";
import { CtxItem } from "../ui/context-menu";
import { handOffSessionToPhone } from "../../lib/handOffToPhone";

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
