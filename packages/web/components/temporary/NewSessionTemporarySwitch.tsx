"use client";
// The new-session composer's Temporary switch, beside its other launch switches: off unless pressed. On, the session is made
// temporary once it exists (store startedTemporary), and the switch says when it is deleted: "Delete after 1 hour idle".
import { useInboxStore } from "../../store/inboxStore";
import { isTemporaryStub } from "../../store/temporarySlice";
import { useTemporaryDeleteWords } from "../../hooks/useTemporarySessions";
import { isConvexId } from "../../lib/entityLinks";
import { ModeSwitch } from "../SessionModeToggles";
import type { ConversationData } from "../conversation/types";

export function NewSessionTemporarySwitch({ conversation }: { conversation: ConversationData }) {
  const words = useTemporaryDeleteWords();
  const id = conversation._id;
  const on = useInboxStore((s) => isTemporaryStub(s.sessions[id]));
  if (isConvexId(id)) return null;
  return (
    <ModeSwitch
      on={on}
      accent="cyan"
      label={words}
      title={words}
      onClick={() => useInboxStore.getState().setStubTemporary(id, !on)}
    />
  );
}
