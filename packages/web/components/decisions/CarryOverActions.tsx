"use client";

import { useState } from "react";
import { useConvex } from "convex/react";
import { Send, Split } from "lucide-react";
import type { ConvexAgentType } from "@codecast/shared/contracts";
import { useInboxStore } from "../../store/inboxStore";
import { useT } from "../../hooks/useI18n";
import { forkAndOpen, handOffAndOpen } from "../../lib/handoffWeb";
import { formatAgentType } from "../AgentTypeIcon";
import { ConsequentialSwitch, type SwitchLedger } from "../consequential/ConsequentialSwitch";

// A card that answering alone cannot get past (useDecisionAnswer's
// cannotGoOn) offers the way on from where the person is: Fork copies this
// session's history into a new one, Hand off starts one from a brief of it.
// Both run the session control menu's own actions on the session's own agent,
// and each starts a session, so each opens its review first (ct-112153).
export function CarryOverActions({ conversationId, className }: { conversationId: string; className?: string }) {
  const t = useT();
  const convex = useConvex();
  const agentType = useInboxStore((s) => {
    const id = s.getConvexId(conversationId) ?? conversationId;
    return (s.sessions[id] ?? s.conversations[id])?.agent_type;
  });
  const agent = (agentType || "claude_code") as ConvexAgentType;
  const agentLabel = formatAgentType(agent);
  const [handingOff, setHandingOff] = useState(false);

  const ledger = (verb: "fork" | "handoff"): SwitchLedger => ({
    name: verb === "fork" ? t("Fork") : t("Hand off"),
    subject: t("This session"),
    shift: null,
    figures: [],
    rows: [
      { k: t("Starts"), v: t("A new session on {agent}", { agent: agentLabel }) },
      { k: t("It gets"), v: verb === "fork" ? t("This session's whole history") : t("A brief of this session, with commands to read the rest") },
      { k: t("This session"), v: verb === "fork" ? t("Stays as it is") : t("Pinned as handed off") },
    ],
    confirm: verb === "fork" ? t("Fork and open") : t("Hand off and open"),
    keep: t("Not now"),
  });

  const button = "inline-flex items-center gap-1.5 rounded-md border border-sol-border px-2.5 py-1 text-meta text-sol-text hover:bg-sol-bg-alt transition-colors disabled:opacity-60 disabled:cursor-wait";
  return (
    <div className={`flex flex-wrap items-center gap-2 ${className ?? ""}`} data-decision-carry-over>
      <span className="text-meta text-sol-text-dim">{t("Carry the work on")}</span>
      <ConsequentialSwitch
        on={false}
        ledger={ledger("fork")}
        onTurnOn={() => forkAndOpen(conversationId, agent, agent)}
        onTurnOff={() => {}}
        trigger={({ press, reviewing }) => (
          <button type="button" onClick={press} aria-haspopup="dialog" aria-expanded={reviewing} className={button} data-decision-fork>
            <Split className="h-3.5 w-3.5" />{t("Fork")}
          </button>
        )}
      />
      <ConsequentialSwitch
        on={false}
        ledger={ledger("handoff")}
        onTurnOn={() => {
          setHandingOff(true);
          handOffAndOpen(convex, conversationId, { agent_type: agent }, agentLabel).catch(() => {}).finally(() => setHandingOff(false));
        }}
        onTurnOff={() => {}}
        trigger={({ press, reviewing }) => (
          <button type="button" onClick={press} disabled={handingOff} aria-haspopup="dialog" aria-expanded={reviewing} className={button} data-decision-handoff>
            <Send className="h-3.5 w-3.5" />{handingOff ? t("Starting the brief…") : t("Hand off")}
          </button>
        )}
      />
    </div>
  );
}
