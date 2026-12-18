// A teammate someone @-tagged who cannot see the session, beside the composer
// (CollabRequestBanner). The runner brings them in after the review this card
// opens itself, so it works wherever the card shows (a permission prompt hides
// the composer, not the card); whoever tagged them sees it waits on the runner.
import { useState, type ReactNode } from "react";
import { SwitchReview } from "./consequential/ConsequentialSwitch";
import { sessionBringInLedger, tagRequestWords, type TagRequest } from "./consequential/sessionBringInLedger";
import { useInboxStore } from "../store/inboxStore";
import { useT } from "../hooks/useI18n";
import { useQueryNoThrow } from "../hooks/useQueryNoThrow";
import { isConvexId } from "../lib/entityLinks";
import { api } from "@codecast/convex/convex/_generated/api";
import type { Id } from "@codecast/convex/convex/_generated/dataModel";

type RequestRow = TagRequest & { grant_id: string; status: string; grantee_image?: string };

/** The tagger's own tags that wait on the runner (collabRequests gives a non-runner only those). */
export const waitingOnRunner = <R extends { status: string; tagged_by?: unknown; can_bring_in?: boolean }>(rows: R[]): R[] =>
  rows.filter((r) => r.status === "requested" && r.tagged_by && !r.can_bring_in);

/** Above the collaborator composer: what someone who is not the runner tagged here and who still waits on the runner. */
export function TaggedWaiting({ conversationId, avatar }: { conversationId: string; avatar: (r: RequestRow) => ReactNode }) {
  const rows = useQueryNoThrow(api.collab.collabRequests, isConvexId(conversationId) ? { conversation_id: conversationId as Id<"conversations"> } : "skip").data as RequestRow[] | undefined;
  const meId = useInboxStore((s) => (s.currentUser?._id ? String(s.currentUser._id) : null));
  const waiting = waitingOnRunner(rows ?? []);
  if (!waiting.length) return null;
  return (
    <div className="mx-auto conv-col px-2 sm:px-4 pt-1.5 space-y-1.5">
      {waiting.map((r) => <TagRequestCard key={r.grant_id} conversationId={conversationId} request={r} meId={meId} avatar={avatar(r)} busy={false} onBringIn={() => {}} onDismiss={() => {}} />)}
    </div>
  );
}

export function TagRequestCard({ conversationId, request: r, meId, avatar, busy, onBringIn, onDismiss }: {
  conversationId: string; request: TagRequest; meId: string | null; avatar: ReactNode; busy: boolean; onBringIn: () => void; onDismiss: () => void;
}) {
  const t = useT();
  const [reviewing, setReviewing] = useState(false);
  const title = useInboxStore((s) => ((s.conversations[conversationId] ?? s.sessions[conversationId]) as { title?: string } | undefined)?.title);
  const name = r.grantee_name || t("A teammate");
  return (
    <div data-tag-request className="flex items-center gap-2.5 px-3 py-2 rounded-xl border border-sol-cyan/30 bg-sol-cyan/10 shadow-lg">
      {avatar}
      <span className="text-xs text-sol-text flex-1 min-w-0 truncate">{tagRequestWords(r, meId)}</span>
      {r.can_bring_in && <>
        <button
          data-bring-in
          onClick={() => setReviewing(true)}
          disabled={busy}
          className="shrink-0 h-7 px-3 rounded-full text-xs font-medium border border-sol-green/50 bg-sol-green/20 text-sol-green hover:bg-sol-green/30 disabled:opacity-50 transition-colors"
        >{t("Bring in")}</button>
        <button
          onClick={onDismiss}
          disabled={busy}
          className="shrink-0 h-7 px-3 rounded-full text-xs font-medium border border-sol-border text-sol-text-muted hover:bg-sol-bg-alt disabled:opacity-50 transition-colors"
        >{t("Dismiss")}</button>
      </>}
      {reviewing && (
        <SwitchReview
          ledger={sessionBringInLedger([name], title || "This session")}
          onClose={() => setReviewing(false)}
          onConfirm={() => { setReviewing(false); onBringIn(); }}
        />
      )}
    </div>
  );
}
