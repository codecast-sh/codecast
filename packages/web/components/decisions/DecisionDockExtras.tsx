"use client";

// Small companions below the agent's decision dock: preload the next decision
// page, then show any advisory observer suggestions for this conversation.
import { PreloadPublishedPage } from "../PublishedPageEmbed";
import { ObserverSuggestions } from "./ObserverSuggestions";

export function DecisionDockExtras({ next, conversationId, showSuggestions, scrollToMessage }: {
  next?: { key: string; reportSlug?: string } | null;
  conversationId?: string;
  showSuggestions: boolean;
  scrollToMessage?: (messageId: string) => void;
}) {
  return (
    <>
      {next?.reportSlug && <PreloadPublishedPage slug={next.reportSlug} decision={next.key.replace(/^decide:/, "")} />}
      {showSuggestions && conversationId && <ObserverSuggestions conversationId={conversationId} scrollToMessage={scrollToMessage} />}
    </>
  );
}
