"use client";

import { useState } from "react";
import { Send, Split } from "lucide-react";
import type { ConvexAgentType } from "@codecast/shared/contracts";
import { useInboxStore } from "../../store/inboxStore";
import { useLiveSessionMeta } from "../../hooks/useLiveSessionMeta";
import { useT } from "../../hooks/useI18n";
import { forkAndOpen } from "../../lib/handoffWeb";
import { formatAgentType } from "../AgentTypeIcon";
import { ConsequentialSwitch, type SwitchLedger } from "../consequential/ConsequentialSwitch";
import { HandoffStep } from "../SessionControlMenu";
import { DropdownMenu, DropdownMenuContent, DropdownMenuTrigger } from "../ui/dropdown-menu";

// A card that answering alone cannot get past (useDecisionAnswer's
// cannotGoOn) offers the way on from where the person is: Fork copies this
// session's history into a new one, Hand off starts one from a brief of it.
// Both run the session control menu's own steps on the session's own agent:
// Fork through its review, Hand off through the menu's HandoffStep (model,
// effort, direction, then submit), so nothing starts on one bare click
// (ct-112153).
export function CarryOverActions({ conversationId, className }: { conversationId: string; className?: string }) {
  const t = useT();
  const agentType = useInboxStore((s) => {
    const id = s.getConvexId(conversationId) ?? conversationId;
    return (s.sessions[id] ?? s.conversations[id])?.agent_type;
  });
  const agent = (agentType || "claude_code") as ConvexAgentType;
  const agentLabel = formatAgentType(agent);
  // The machine the session runs on lists its own models, as in the menu.
  const ownerDeviceId = useLiveSessionMeta(conversationId)?.ownerDeviceId;
  const [handoffOpen, setHandoffOpen] = useState(false);

  const forkLedger: SwitchLedger = {
    name: t("Fork"),
    subject: t("This session"),
    shift: null,
    figures: [],
    rows: [
      { k: t("Starts"), v: t("A new session on {agent}", { agent: agentLabel }) },
      { k: t("It gets"), v: t("This session's whole history") },
      { k: t("This session"), v: t("Stays as it is") },
    ],
    confirm: t("Fork and open"),
    keep: t("Not now"),
  };

  const button = "inline-flex items-center gap-1.5 rounded-md border border-sol-border px-2.5 py-1 text-meta text-sol-text hover:bg-sol-bg-alt transition-colors";
  return (
    <div className={`flex flex-wrap items-center gap-2 ${className ?? ""}`} data-decision-carry-over>
      <span className="text-meta text-sol-text-dim">{t("Carry the work on")}</span>
      <ConsequentialSwitch
        on={false}
        ledger={forkLedger}
        onTurnOn={() => forkAndOpen(conversationId, agent, agent)}
        onTurnOff={() => {}}
        trigger={({ press, reviewing }) => (
          <button type="button" onClick={press} aria-haspopup="dialog" aria-expanded={reviewing} className={button} data-decision-fork>
            <Split className="h-3.5 w-3.5" />{t("Fork")}
          </button>
        )}
      />
      <DropdownMenu open={handoffOpen} onOpenChange={setHandoffOpen}>
        <DropdownMenuTrigger asChild>
          <button type="button" className={button} data-decision-handoff>
            <Send className="h-3.5 w-3.5" />{t("Hand off")}
          </button>
        </DropdownMenuTrigger>
        <DropdownMenuContent align="start" className="w-[21rem] max-w-[calc(100vw-1rem)] p-0">
          <HandoffStep conversationId={conversationId} agent={agent} ownerDeviceId={ownerDeviceId} onDone={() => setHandoffOpen(false)} />
        </DropdownMenuContent>
      </DropdownMenu>
    </div>
  );
}
