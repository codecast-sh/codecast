"use client";
// The new-session composer's No memory switch, beside Temporary: off unless pressed. On, the create asks for a session that reads no
// other session and leaves nothing for later ones, and one short line says what that covers for the agent picked (it follows a change
// of agent), opening the full words. It lives on the stub and rides every create made from it (createOptionsFromStub). Fixed at the
// start: a created session has no switch. It changes nothing about who sees the session, and is independent of Temporary.
import { useInboxStore } from "../../store/inboxStore";
import { isConvexId } from "../../lib/entityLinks";
import { useNoMemoryMachineNote, useNoMemoryWords } from "../../hooks/useNoMemory";
import { useT } from "../../hooks/useI18n";
import { ModeSwitch } from "../SessionModeToggles";
import { NoMemoryDetails } from "./NoMemoryDetails";
import type { ConversationData } from "../conversation/types";

export function NewSessionNoMemorySwitch({ conversation }: { conversation: ConversationData }) {
  const t = useT();
  const id = String(conversation._id);
  const on = useInboxStore((s) => (s.sessions[id] as any)?.no_memory === true);
  const agentType = useInboxStore((s) => ((s.sessions[id] as any)?.agent_type ?? (s.conversations[id] as any)?.agent_type) as string | undefined);
  const words = useNoMemoryWords(agentType);
  const target = useInboxStore((s) => (s.sessions[id] as any)?.target_device_id as string | undefined);
  const machineNote = useNoMemoryMachineNote(target);
  if (isConvexId(id)) return null;
  return (
    <span className="inline-flex min-w-0 flex-wrap items-center gap-x-2" data-no-memory-switch>
      <span className="flex-shrink-0 whitespace-nowrap">
        <ModeSwitch
          on={on}
          accent="violet"
          label={t("No memory")}
          title={t("Starts without memory, fixed for the session")}
          onClick={() => useInboxStore.getState().setStubNoMemory(id, !on)}
        />
      </span>
      {on && (
        <NoMemoryDetails agentType={agentType} className="flex-shrink-0 whitespace-nowrap text-meta text-sol-text-dim underline decoration-dotted underline-offset-2 hover:text-sol-text">
          {words.line}
        </NoMemoryDetails>
      )}
      {on && machineNote && <span className="min-w-0 max-w-full text-meta text-sol-yellow" title={machineNote} data-no-memory-machine>{machineNote}</span>}
    </span>
  );
}
