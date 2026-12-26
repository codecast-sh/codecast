"use client";
// The pills after a conversation's title: the calls it came from, an offer to open a browser pane, and the Temporary marker. One
// component so the header lists them in one place (ConversationView).
import { SessionCallPill } from "../calls/SessionCallPill";
import { BrowserPaneOfferChip } from "../browser/BrowserPaneOfferChip";
import { TemporaryPill } from "./TemporaryPill";

export function SessionTitlePills({ conversationId, title, messages, agentRunning }: { conversationId: string; title: string; messages: number; agentRunning?: boolean }) {
  return (
    <>
      <SessionCallPill conversationId={conversationId} />
      <BrowserPaneOfferChip conversationId={conversationId} />
      <TemporaryPill key={conversationId} conversationId={conversationId} title={title} messages={messages} agentRunning={agentRunning} />
    </>
  );
}
