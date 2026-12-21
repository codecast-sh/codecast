"use client";
// Fire and forget (docs/architecture/fire-and-forget.md): the new-session
// composer's Ship it switch. On, the send starts a session that makes the
// change, ships it through the project's default flow to production and stays
// out of every list; it comes back only when it needs the person. The start is
// lib/fireAndForget, the send gate hooks/useFireAndForget.
import { useInboxStore } from "../store/inboxStore";
import { useFireAndForgetOn } from "../hooks/useFireAndForget";
import { isConvexId } from "../lib/entityLinks";
import { ModeSwitch } from "./SessionModeToggles";
import type { ConversationData } from "./conversation/types";

/** The switch, beside the composer's other launch switches. Shown only before the session exists. */
export function NewSessionShipSwitch({ conversation }: { conversation: ConversationData }) {
  const id = conversation._id;
  const on = useFireAndForgetOn(id);
  if (isConvexId(id)) return null;
  return (
    <ModeSwitch
      on={on}
      accent="violet"
      label="ship it"
      title="Fire and forget: the session makes the change, ships it to production and stays out of your inbox unless it needs you"
      onClick={() => useInboxStore.getState().setStubFireAndForget(id, !on)}
    />
  );
}
