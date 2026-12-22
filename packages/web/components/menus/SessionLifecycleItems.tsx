import { Timer } from "lucide-react";
import { toast } from "sonner";
import { offersMakeTemporary } from "../temporary/temporaryRules";
import { CtxItem } from "../ui/context-menu";
import { useInboxStore } from "../../store/inboxStore";
import { isParkedDispatchError } from "../../store/mutativeMiddleware";
import { useT } from "../../hooks/useI18n";
import { useTemporaryDeleteWords } from "../../hooks/useTemporarySessions";
import { temporaryErrorText } from "../../lib/temporaryErrors";
import { HandoffToDeviceItem } from "./HandoffToDeviceItem";

type SessionLike = { user_id?: unknown; parent_conversation_id?: unknown; is_subagent?: boolean; is_private?: boolean; team_visibility?: string | null; team_id?: unknown };

/** A session's own lifecycle in its menu: Handoff to Device, and the person's own session made temporary (the row says when it is
 *  deleted: "Delete after 1 hour idle") or kept once it is, also after it expired and until its rows go. Delete now is in the header's marker, which stays on screen while its review is open. */
export function SessionLifecycleItems({ id, session }: { id: string; session: SessionLike }) {
  const t = useT();
  const deleteWords = useTemporaryDeleteWords();
  const row = useInboxStore((s) => s.temporarySessions?.[id]);
  const mine = useInboxStore((s) => !!s.currentUser?._id && String(s.currentUser._id) === String(session.user_id ?? ""));
  const fail = (e: unknown) => { if (!isParkedDispatchError(e)) toast.error(temporaryErrorText(e, t)); };
  const store = useInboxStore.getState;
  const offerMake = offersMakeTemporary(id, !!row && row.phase !== "kept", mine, session);
  return (
    <>
      <HandoffToDeviceItem id={id} />
      {offerMake && <CtxItem icon={Timer} onSelect={() => store().markTemporary(id).catch(fail)}>{deleteWords}</CtxItem>}
      {(row?.phase === "active" || row?.phase === "expired") && <CtxItem icon={Timer} onSelect={() => store().keepTemporary(id).catch(fail)}>{t("Keep this session")}</CtxItem>}
    </>
  );
}
