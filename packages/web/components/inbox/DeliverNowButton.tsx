"use client";

import { Zap } from "lucide-react";
import { useInboxStore } from "../../store/inboxStore";
import { deliverNow } from "../../lib/sendWait";
import type { CardLine } from "../../lib/sessionCardLine";

/**
 * The control a session line carries when its reason is a message waiting on
 * the agent's turn (sessionCardLine deliverNow): stop the turn and deliver it
 * now. Every surface that draws the line puts it beside the reason.
 */
export function DeliverNowButton({ sessionId, line }: { sessionId: string; line: Pick<CardLine, "deliverNow"> }) {
  const how = line.deliverNow;
  if (!how) return null;
  return (
    <button
      type="button"
      data-mc-deliver-now={how}
      title="Stop the agent's turn and deliver your message now"
      onClick={(e) => {
        e.stopPropagation();
        deliverNow(useInboxStore.getState(), sessionId, how);
      }}
      onKeyDown={(e) => e.stopPropagation()}
      className="ml-1.5 inline-flex items-center gap-0.5 align-baseline rounded px-1 text-meta font-medium text-sol-cyan hover:bg-sol-cyan/10 hover:underline"
    >
      <Zap aria-hidden className="w-3 h-3" />Send now
    </button>
  );
}
