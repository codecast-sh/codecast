"use client";
// Start a request over in a fresh session (ct-110975): one confirm, then a new
// session in the same folder, on the same agent and model, gets the prompt
// word for word, and the old session is killed (its conversation stays). It
// rides the one spawn route (lib/spawnSession) and the one kill route (the
// surface's onKill, else animatedHideSessions), so nothing here creates, sends
// or kills a second way.
import * as React from "react";
import { RotateCcw } from "lucide-react";
import { useConvex } from "convex/react";
import { api } from "@codecast/convex/convex/_generated/api";
import { isNavigableUserMessage, stripContextTags } from "@codecast/convex/convex/userMessagesFilter";
import { useInboxStore, isConvexId, type InboxSession } from "../../store/inboxStore";
import { spawnSessionWithPrompt } from "../../lib/spawnSession";
import { isSessionKilled } from "../../lib/sessionRetirement";
import { animatedHideSessions } from "../../store/undoActions";
import { SwitchReview, type SwitchLedger } from "../consequential/ConsequentialSwitch";
import { killReviewOf } from "../consequential/killReview";
import type { TaskRow } from "../triggerTasks";
import { CtxItem, CtxMenuClose } from "../ui/context-menu";

const preview = (s: string) => {
  const line = s.replace(/\s+/g, " ").trim();
  return line.length > 80 ? `${line.slice(0, 79)}…` : line;
};

/** The confirm: what starts, what it is sent, and what happens to the old session. `prompt` null = still reading it. */
export function startOverLedger(session: InboxSession, prompt: string | null): SwitchLedger {
  const killed = isSessionKilled(session);
  const cutOff = !killed
    ? (killReviewOf([session], Object.values(useInboxStore.getState().agentTasks ?? {}) as TaskRow[])?.rows ?? []).filter((r) => r.k !== "To undo")
    : [];
  const agent = (session.agent_type ?? "claude_code").replace(/_/g, " ");
  return {
    name: "Start over",
    subject: session.title || "Untitled session",
    shift: null,
    figures: [{ value: "1", label: "new session starts" }],
    rows: [
      { k: "Folder", v: session.project_path || session.git_root || "Default folder" },
      { k: "Agent", v: session.model ? `${agent} · ${session.model}` : agent },
      { k: "Sends", v: prompt === null ? "Reading the first message…" : preview(prompt) },
      killed
        ? { k: "This session", v: "Already killed" }
        : { k: "This session", v: "Killed · its conversation stays", tone: "warn" as const },
      ...cutOff,
    ],
    confirm: "Start over",
    keep: "Cancel",
    ...(prompt === null ? { blocked: "Reading the first message" } : prompt === "" ? { blocked: "No prompt to send" } : {}),
  };
}

/** Starts the new session with `prompt`, opens it, and kills the old one unless it already is. */
export function startOver(session: InboxSession, prompt: string, onKill?: () => void) {
  const store = useInboxStore.getState();
  const { stubId } = spawnSessionWithPrompt({
    prompt,
    agentType: session.agent_type,
    projectPath: session.project_path || session.git_root || undefined,
    model: session.model ?? undefined,
    failureLabel: "Failed to start the session over",
  });
  store.navigateToSession(stubId, "gesture");
  if (isSessionKilled(session)) return;
  if (onKill) onKill();
  else void animatedHideSessions([session._id], "kill");
}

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
