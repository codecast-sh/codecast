"use client";
// The new-session composer's Temporary switch, beside its other launch switches: off unless pressed. On, the session is made
// temporary once it exists (store startedTemporary): it expires after it sits idle, and Keep turns it into an ordinary one.
import { useInboxStore } from "../../store/inboxStore";
import { isTemporaryStub } from "../../store/temporarySlice";
import { useT } from "../../hooks/useI18n";
import { isConvexId } from "../../lib/entityLinks";
import { ModeSwitch } from "../SessionModeToggles";
import type { ConversationData } from "../conversation/types";

export function NewSessionTemporarySwitch({ conversation }: { conversation: ConversationData }) {
  const t = useT();
  const id = conversation._id;
  const on = useInboxStore((s) => isTemporaryStub(s.sessions[id]));
  if (isConvexId(id)) return null;
  return (
    <ModeSwitch
      on={on}
      accent="cyan"
      label={t("temporary")}
      title={t("Temporary: the session is deleted after it sits idle, unless you keep it")}
      onClick={() => useInboxStore.getState().setStubTemporary(id, !on)}
    />
  );
}
