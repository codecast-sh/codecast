// Read aloud's window-level half: the Stop control while anything plays, the
// reading of new replies in the open conversation (Settings › Voice › Read
// new replies), and what silences the voice: the switch going off, a huddle,
// and leaving the conversation (the active tab or the side panel no longer
// shows it; background tabs stay mounted, so their buttons say nothing).
// Dictation stops it where it starts (lib/dictation/host).
//
// New replies: the open conversation is the focused session while it is on
// screen (viewedConversationIds), button or no button. Its messages as they
// stand when it opens are history and never read. Nothing is read while the
// agent's turn is running (the app's own "working"), and then only the turn's
// last reply, once it has held still. Each reply once, nothing in a hidden
// window unless the voice is already going, and one window reads a reply
// (Web Locks).
import { useRef, useState, useSyncExternalStore } from "react";
import { useConvex } from "convex/react";
import { Square, Volume2 } from "lucide-react";
import { toast } from "sonner";
import { hasSpeakableText, speakableText } from "@codecast/shared/contracts/readAloud";
import { READ_ALOUD_IDLE, createReplyWatcher, type WatchedMessage } from "@codecast/shared/contracts/readAloudPlayer";
import { tActive } from "@codecast/shared/i18n";
import { isConvexId, useInboxStore } from "../../store/inboxStore";
import { useConversationWorking } from "../simple/useLane";
import { useT } from "../../hooks/useI18n";
import { useWatchEffect } from "../../hooks/useWatchEffect";
import { claimReply } from "../../lib/readAloud/crossWindow";
import { bindReadAloudConvex, enqueueReadAloud, readAloudBusy, readAloudState, stopReadAloud, stopReadAloudUnlessFor, subscribeReadAloud } from "../../lib/readAloud/player";
import { tailSig, type Row } from "../../lib/readAloud/tailSig";
import { useReadAloudMode } from "../../lib/readAloud/useReadAloud";
import { viewedConversationIds } from "../../lib/readAloud/viewing";

const callOn = (s: { call: { phase: string } }) => s.call.phase === "connecting" || s.call.phase === "connected";

export function ReadAloudRuntime() {
  const convex = useConvex();
  const t = useT();
  const mode = useReadAloudMode();
  const focused = useInboxStore((s) => s.currentSessionId);
  // A digest, not the list: the store hands a new array on every read.
  const viewedKey = useInboxStore((s) => viewedConversationIds(s).join(","));
  const open = !!focused && viewedKey.split(",").includes(focused);
  const active = mode === "auto" && open ? focused : null;
  const working = useConversationWorking(active ?? "");
  const sig = useInboxStore((s) => (active ? tailSig(s.messages[active] as Row[] | undefined) : 0));
  const inCall = useInboxStore(callOn);
  const state = useSyncExternalStore(subscribeReadAloud, readAloudState, () => READ_ALOUD_IDLE);
  const [tick, setTick] = useState(0);
  const [watcher] = useState(() => createReplyWatcher({ speakable: hasSpeakableText }));
  const opened = useRef<{ id: string; at: number } | null>(null);

  useWatchEffect(() => {
    bindReadAloudConvex(convex);
    return () => bindReadAloudConvex(null);
  }, [convex]);

  useWatchEffect(() => {
    if (!mode || inCall) stopReadAloud();
  }, [mode, inCall]);

  // The voice goes with the conversation it was reading for.
  useWatchEffect(() => {
    stopReadAloudUnlessFor(viewedKey ? viewedKey.split(",") : []);
  }, [viewedKey, state.messageId]);

  useWatchEffect(() => {
    if (state.error) toast.error(tActive(state.error));
  }, [state.error]);

  useWatchEffect(() => {
    if (!active || inCall) {
      watcher.reset();
      opened.current = null;
      return;
    }
    if (opened.current?.id !== active) opened.current = { id: active, at: Date.now() };
    const rows = (useInboxStore.getState().messages[active] ?? []) as Row[];
    const messages: WatchedMessage[] = rows.map((m) => ({ id: m._id, role: m.role, timestamp: m.timestamp, content: m.content }));
    const { read, recheckIn } = watcher.observe({ conversationId: active, ready: true, messages, notBefore: opened.current.at, working });
    // A hidden window reads nothing new unless it is already talking.
    const mayStart = (document.visibilityState === "visible" || readAloudState().phase !== "idle") && !readAloudBusy();
    for (const id of mayStart ? read : []) {
      const row = rows.find((m) => m._id === id);
      if (!row || !isConvexId(id)) continue;
      void claimReply(id).then((mine) => {
        if (mine) enqueueReadAloud({ conversationId: active, messageId: id, text: speakableText(row.content) });
      });
    }
    if (recheckIn == null) return;
    const h = setTimeout(() => setTick((n) => n + 1), recheckIn + 20);
    return () => clearTimeout(h);
  }, [active, sig, tick, inCall, working, watcher]);

  if (state.phase === "idle") return null;
  return (
    <div
      role="status"
      className="fixed bottom-4 right-4 z-50 flex items-center gap-2 rounded-full border border-sol-border bg-sol-bg py-1 pl-3 pr-1 text-meta text-sol-text shadow-md"
    >
      <Volume2 className="h-3.5 w-3.5 text-sol-text-dim" aria-hidden />
      <span>{t("Reading aloud")}</span>
      {state.queued > 0 ? <span className="tabular-nums text-sol-text-dim">+{state.queued}</span> : null}
      <button type="button" onClick={stopReadAloud} aria-label={t("Stop reading")} title={t("Stop reading")} className="rounded-full p-1.5 text-sol-text-dim transition-colors hover:bg-sol-bg-alt hover:text-sol-text">
        <Square className="h-3.5 w-3.5" />
      </button>
    </div>
  );
}
