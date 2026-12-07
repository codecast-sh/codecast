"use client";

// The line under a sent message whose session is parked on a block (a usage
// limit, a full context, a lost login, a safety stop): the session takes no message until
// the block clears, so the bubble says which block holds it and carries the
// press that clears it, the same one the blocked-sessions panel and the park
// card offer. Without it the bubble read "Queued — delivering" for a message
// nothing was taking (ct-106804).

import type { ReactNode } from "react";
import { accountDisplayName } from "@codecast/shared/contracts";
import { useInboxStore } from "../../store/inboxStore";
import { BLOCKED_REVIVE_TTL_MS } from "../../store/inboxOverlays";
import { apiErrorBadge } from "../../lib/apiErrorBadge";
import { useLimitRecovery } from "../../hooks/useLimitRecovery";
import { continueOnAccount, limitContinueTarget } from "../../lib/limitContinue";

// The blocks a sent message cannot lift by itself. After a dropped
// connection, a throttle or a failed request, any message retries the turn,
// so the message on its way is the fix and the ordinary delivery line is
// honest.
const BLOCK_WORDS: Record<string, string> = {
  limit: "usage limit reached",
  context: "context window full",
  auth: "signed out",
  safety: "stopped for safety review",
};

/** The block a session is parked on that holds a sent message (its kind), or
 *  null when there is none or a continue for it is already in flight. */
export function pendingBlockOf(
  s: { sessions: Record<string, any>; conversations: Record<string, any>; blockedReviveRequestedAt: Record<string, number> },
  conversationId: string | undefined,
  now: number,
): string | null {
  if (!conversationId) return null;
  const row = s.sessions[conversationId] ?? s.conversations[conversationId];
  if (!row?.pending_api_error) return null;
  const revivedAt = s.blockedReviveRequestedAt?.[conversationId];
  if (revivedAt != null && now - revivedAt < BLOCKED_REVIVE_TTL_MS) return null;
  const kind = row.pending_api_error_kind;
  return kind && BLOCK_WORDS[kind] ? kind : null;
}

export function BlockedPendingLine({ conversationId, kind, children }: { conversationId: string; kind: string; children?: ReactNode }) {
  const badge = apiErrorBadge(kind);
  return (
    <div className="flex items-center flex-wrap gap-2 mt-2 pl-8 text-xs text-sol-text-muted" data-testid="pending-message-blocked">
      <span className="w-1.5 h-1.5 rounded-full bg-amber-400/70 flex-shrink-0" />
      <span title={badge?.title}>Held: {BLOCK_WORDS[kind]}</span>
      {kind === "limit" ? <LimitFix conversationId={conversationId} /> : <BlockFix conversationId={conversationId} kind={kind} />}
      {children}
    </div>
  );
}

const FIX_CLASS = "rounded border border-amber-500/40 px-2 py-0.5 text-meta font-semibold text-amber-600 dark:text-amber-400 hover:bg-amber-500/10";

// A usage limit: continue on the account the park card would pick, else on
// the current one (which resumes once the window resets).
function LimitFix({ conversationId }: { conversationId: string }) {
  const parkedAt = useInboxStore((s) => s.sessions[conversationId]?.pending_api_error_at ?? undefined);
  const { now, device } = useLimitRecovery(conversationId, parkedAt, true);
  const { best } = limitContinueTarget(device, now, true);
  const target = best && device?.online && !device.is_remote ? best : undefined;
  const label = target ? accountDisplayName(device?.profiles ?? [], target.email ?? target.name) : undefined;
  return (
    <button type="button" className={FIX_CLASS} onClick={(e) => { e.stopPropagation(); continueOnAccount(conversationId, target); }}
      title={target ? `Switch the owner machine to ${label}, restart this session, and continue it there` : "Send continue to this session on its current account"}>
      {label ? `Continue on ${label}` : "Continue"}
    </button>
  );
}

function BlockFix({ conversationId, kind }: { conversationId: string; kind: string }) {
  // Nothing codecast sends lifts a safety stop.
  if (kind === "safety") return null;
  // A plain continue sends the same oversized prompt again.
  if (kind === "context") {
    const compact = () => {
      const store = useInboxStore.getState();
      store.sendMessage(conversationId, "/compact");
      store.markBlockedReviveRequested([conversationId]);
    };
    return (
      <button type="button" className={FIX_CLASS} onClick={(e) => { e.stopPropagation(); compact(); }} title="Send /compact: replaces the conversation so far with a summary and keeps going">
        Compact
      </button>
    );
  }
  // Signed out: the panel's Continue restarts the session on the machine's
  // current login, which picks up a fresh sign-in.
  return (
    <button type="button" className={FIX_CLASS} onClick={(e) => { e.stopPropagation(); continueOnAccount(conversationId); }} title="Restart this session on the machine's current login and continue it">
      Continue
    </button>
  );
}
