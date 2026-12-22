import { Timer } from "lucide-react";
import { toast } from "sonner";
import { CtxItem } from "../ui/context-menu";
import { useInboxStore } from "../../store/inboxStore";
import { isParkedDispatchError } from "../../store/mutativeMiddleware";
import { useT } from "../../hooks/useI18n";
import { serverErrorText } from "../../lib/errorCause";
import { isConvexId } from "../../lib/entityLinks";
import { HandoffToDeviceItem } from "./HandoffToDeviceItem";

/** A session's own lifecycle in its menu: Handoff to Device, and the person's own session made temporary (it expires after it sits
 *  idle) or kept once it is. Delete now is in the header's marker, which stays on screen while its review is open. */
export function SessionLifecycleItems({ id, session }: { id: string; session: { user_id?: unknown; parent_conversation_id?: unknown; is_subagent?: boolean } }) {
  const t = useT();
  const row = useInboxStore((s) => s.temporarySessions?.[id]);
  const mine = useInboxStore((s) => !!s.currentUser?._id && String(s.currentUser._id) === String(session.user_id ?? ""));
  const fail = (e: unknown) => { if (!isParkedDispatchError(e)) toast.error(serverErrorText(e)); };
  const store = useInboxStore.getState;
  const offerMake = mine && !row && isConvexId(id) && !session.parent_conversation_id && !session.is_subagent;
  return (
    <>
      <HandoffToDeviceItem id={id} />
      {offerMake && <CtxItem icon={Timer} onSelect={() => store().markTemporary(id).catch(fail)}>{t("Make temporary")}</CtxItem>}
      {row?.phase === "active" && <CtxItem icon={Timer} onSelect={() => store().keepTemporary(id).catch(fail)}>{t("Keep this session")}</CtxItem>}
    </>
  );
}
