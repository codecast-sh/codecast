"use client";
// Start a request over in a fresh session (ct-110975): the session menu's item
// and the review both it and a message's toolbar button open. The ledger and
// the act are in consequential/startOverLedger.
import * as React from "react";
import { RotateCcw } from "lucide-react";
import { useConvex } from "convex/react";
import { api } from "@codecast/convex/convex/_generated/api";
import { isNavigableUserMessage, stripContextTags } from "@codecast/convex/convex/userMessagesFilter";
import { useInboxStore, isConvexId, type InboxSession } from "../../store/inboxStore";
import { SwitchReview } from "../consequential/ConsequentialSwitch";
import { startOver, startOverLedger } from "../consequential/startOverLedger";
import { CtxItem, CtxMenuClose } from "../ui/context-menu";

/** The session's first prompt, whole: read from the start of the conversation (the navigator's list cuts long prompts). */
function useFirstPrompt(sessionId: string, enabled: boolean): string | null {
  const convex = useConvex();
  const [prompt, setPrompt] = React.useState<string | null>(null);
  React.useEffect(() => {
    if (!enabled) return;
    const pick = (rows: any[] | undefined) => {
      const first = (rows ?? []).find((m) => isNavigableUserMessage(m) && stripContextTags(m.content ?? "").trim());
      return first ? stripContextTags(first.content).trim() : "";
    };
    if (!isConvexId(sessionId)) { setPrompt(pick(useInboxStore.getState().messages[sessionId])); return; }
    let live = true;
    convex
      .query(api.conversations.getMessagesAroundTimestamp, { conversation_id: sessionId, center_timestamp: 0, limit_before: 1, limit_after: 50 })
      .then((r: any) => { if (live) setPrompt(pick(r?.messages)); })
      .catch(() => { if (live) setPrompt(""); });
    return () => { live = false; };
  }, [convex, sessionId, enabled]);
  return enabled ? prompt : null;
}

/** The review; `prompt` given = start over with that message, else the session's first prompt. */
export function StartOverReview({ session, prompt, onKill, onClose, onDone }: { session: InboxSession; prompt?: string; onKill?: () => void; onClose: () => void; onDone?: () => void }) {
  const first = useFirstPrompt(session._id, prompt === undefined);
  const text = prompt ?? first;
  return (
    <SwitchReview
      ledger={startOverLedger(session, text)}
      onClose={onClose}
      onConfirm={() => { if (!text) return; onClose(); onDone?.(); startOver(session, text, onKill); }}
    />
  );
}

/** The session menu's item. The menu stays open behind the review, which keeps the review mounted. */
export function StartOverItem({ session, onKill }: { session: InboxSession; onKill?: () => void }) {
  const [reviewing, setReviewing] = React.useState(false);
  const closeMenu = React.useContext(CtxMenuClose);
  return (
    <>
      <CtxItem icon={RotateCcw} onSelect={(e) => { e.preventDefault(); setReviewing(true); }} data-start-over>
        Start over in a new session…
      </CtxItem>
      {reviewing && <StartOverReview session={session} onKill={onKill} onClose={() => setReviewing(false)} onDone={closeMenu ?? undefined} />}
    </>
  );
}
