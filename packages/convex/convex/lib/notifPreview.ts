import { isInternalNote, isPassReply } from "@codecast/shared/contracts/passReply";

export function notifPreview(text: string | undefined | null, max = 200): string | null {
  const cleaned = (text || "").replace(/\s+/g, " ").trim();
  if (!cleaned) return null;
  return cleaned.length > max ? cleaned.slice(0, max - 1) + "…" : cleaned;
}

/** The agent's last message as an alert quotes it. A pass or a working note says nothing to quote. */
export function agentWordsPreview(lastMsg: { role?: string; content?: string | null } | null | undefined, max?: number): string | null {
  return lastMsg?.role === "assistant" && !isPassReply(lastMsg.content) && !isInternalNote(lastMsg.content) ? notifPreview(lastMsg.content, max) : null;
}
