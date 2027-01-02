/**
 * One Needs You card for several sessions stuck on the same machine's setup
 * (contracts groupSharedBlockers): the Chrome extension, or the macOS grants
 * cast computer needs. The fix is one person's step on one machine, so the
 * card carries that step once (the same panel the transcript's setup card
 * shows) and lists the sessions waiting on it; once setup reads ready, one
 * press tells every one of them to carry on.
 */

import { useState } from "react";
import { api } from "@codecast/convex/convex/_generated/api";
import { AGENT_SETUP_CONTINUE_MESSAGE, SHARED_BLOCKER_TITLE, deviceDisplayName, type SharedBlockerGroup } from "@codecast/shared/contracts";
import { useStoredQuery } from "../../hooks/useStoredQuery";
import { sessionTitleText } from "../../lib/sessionCard";
import { useInboxStore, type InboxSession } from "../../store/inboxStore";
import { AgentToolSetupPanel } from "../conversation/blocks/AgentToolSetupCard";
import { useAgentToolSetup } from "../../lib/useAgentToolSetup";

const clock = (ts: number) => new Date(ts).toLocaleTimeString([], { hour: "numeric", minute: "2-digit" });

export function SharedBlockerCard({
  group,
  activeSessionId,
  onOpen,
}: {
  group: SharedBlockerGroup<InboxSession>;
  activeSessionId?: string | null;
  onOpen: (session: InboxSession, e?: React.MouseEvent) => void;
}) {
  const first = group.sessions[0];
  // Enrichment only: without it the card still shows the steps, just unnamed.
  const machineQuery = useStoredQuery(api.devices.getConversationMachine, { conversation_id: first._id as any });
  const machine = machineQuery.data as
    | { is_mine?: boolean; label?: string; platform?: string }
    | null
    | undefined;
  const machineName = machine ? deviceDisplayName(machine as any) : null;
  // Wait for permission before either hook sends a setup command.
  const canAct = machineQuery.live && machine?.is_mine === true;
  // The same check the panel below runs (one per machine and tool, shared):
  // once the setup is done the headline stops saying it is missing.
  const ready = !!useAgentToolSetup({ conversationId: first._id }, group.tool, canAct).status?.ready;
  const [continued, setContinued] = useState(false);
  const n = group.sessions.length;

  const continueAll = () => {
    setContinued(true);
    const send = useInboxStore.getState().sendMessage;
    for (const sess of group.sessions) send(sess._id, AGENT_SETUP_CONTINUE_MESSAGE[group.tool]);
  };

  return (
    <div data-cc-shared-blocker={group.key} className="mx-2 my-1 rounded-md border border-sol-orange/50 bg-sol-orange/[0.07] px-3 py-2 space-y-1.5">
      <div className="flex flex-wrap items-baseline gap-x-2 text-[13px]">
        <span className="font-semibold text-sol-text">{ready ? "Ready to continue" : SHARED_BLOCKER_TITLE[group.tool]}</span>
        <span className="text-meta text-sol-text-muted">
          {n} sessions waiting{machineName ? ` · ${machineName}` : ""} · since {clock(group.since)}
        </span>
      </div>
      <AgentToolSetupPanel
        tool={group.tool}
        target={{ conversationId: first._id }}
        machineName={machineName}
        canAct={canAct}
        compact
        afterReady={() =>
          continued ? (
            <span className="text-sol-text-muted">Told {n} sessions to continue</span>
          ) : (
            <button
              type="button"
              className="ml-1 px-2 py-0.5 rounded border border-sol-green/40 bg-sol-green/10 text-sol-green hover:bg-sol-green/20"
              onClick={continueAll}
            >
              Tell all {n} to continue
            </button>
          )
        }
      />
      <ul className="border-l-2 border-sol-border pl-2.5 space-y-0.5">
        {group.sessions.map((sess) => (
          <li key={sess._id}>
            <button
              type="button"
              onClick={(e) => onOpen(sess, e)}
              className={`block w-full truncate text-left text-[12px] hover:text-sol-text ${sess._id === activeSessionId ? "text-sol-text font-medium" : "text-sol-text-muted"}`}
            >
              {sessionTitleText(sess) || "Untitled session"}
            </button>
          </li>
        ))}
      </ul>
    </div>
  );
}
