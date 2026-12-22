// Read aloud's window-level half: the Stop control while anything plays, the
// reading of new replies in the open conversation (Settings › Voice › Read
// new replies), and what silences the voice: the switch going off, a huddle,
// and leaving the place it was asked in: the conversations on screen (every
// pane of a split tab), or, for a press in another surface (a task page's
// thread, a peek, a map card), that surface while it is attached and shown.
// Background tabs stay mounted, so their buttons say nothing.
// Dictation stops it where it starts (lib/dictation/host).
//
// New replies: the open conversation is the focused pane's session while it is
// on screen (viewedConversationIds), button or no button. Its messages as they
// stand when it opens are history and never read. Nothing is read while the
// agent's turn is open (running, or waiting on the person: lib/readAloud/turn),
// and then only the turn's last reply, once it has held still and while it is
// still new. Each reply once, nothing in a hidden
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
import { subscribeWalkie } from "../../lib/calls/walkie";
import { useReplyTurn } from "../../hooks/useReplyTurn";
import { useT } from "../../hooks/useI18n";
import { useWatchEffect } from "../../hooks/useWatchEffect";
import { claimReply } from "../../lib/readAloud/crossWindow";
import { bindReadAloudConvex, enqueueReadAloud, readAloudBusy, readAloudState, stopReadAloud, stopReadAloudUnlessFor, subscribeReadAloud } from "../../lib/readAloud/player";
import { tailSig, type Row } from "../../lib/readAloud/tailSig";
import { useReadAloudMode } from "../../lib/readAloud/useReadAloud";
import { focusedConversationId, viewedConversationIds } from "../../lib/readAloud/viewing";

/** How often a read pressed outside the open conversations looks at whether its place is still shown. */
const PLACE_CHECK_MS = 1000;

export function ReadAloudRuntime() {
  const convex = useConvex();
  const t = useT();
  const mode = useReadAloudMode();
  const focused = useInboxStore((s) => focusedConversationId(s));
  const activeTabId = useInboxStore((s) => s.activeTabId);
  // A digest, not the list: the store hands a new array on every read.
  const viewedKey = useInboxStore((s) => viewedConversationIds(s).join(","));
  const open = !!focused && viewedKey.split(",").includes(focused);
  const active = mode === "auto" && open ? focused : null;
  const turn = useReplyTurn(active ?? "");
  const sig = useInboxStore((s) => (active ? tailSig(s.messages[active] as Row[] | undefined) : 0));
  // A huddle (this window's or the voice host's), a recording, dictation, a voice message.
  useInboxStore((s) => s.call.phase); // this window's own call moves the store, not the walkie
  const busy = useSyncExternalStore(subscribeWalkie, readAloudBusy, () => null);
  const state = useSyncExternalStore(subscribeReadAloud, readAloudState, () => READ_ALOUD_IDLE);
  const [tick, setTick] = useState(0);
  const [watcher] = useState(() => createReplyWatcher({ speakable: hasSpeakableText }));
  const opened = useRef<{ id: string; at: number } | null>(null);

  useWatchEffect(() => {
    bindReadAloudConvex(convex);
    return () => bindReadAloudConvex(null);
  }, [convex]);

  useWatchEffect(() => {
    if (!mode || busy) stopReadAloud();
  }, [mode, busy]);

  // The voice goes with the conversation it was reading for.
  useWatchEffect(() => {
    const shown = viewedKey ? viewedKey.split(",") : [];
    stopReadAloudUnlessFor(shown);
    if (state.phase === "idle") return;
    // A place that is hidden or closed changes no store field of ours: look again now and then.
    const h = setInterval(() => stopReadAloudUnlessFor(shown), PLACE_CHECK_MS);
    return () => clearInterval(h);
  }, [viewedKey, activeTabId, state.messageId, state.phase]);

  useWatchEffect(() => {
    if (state.error) toast.error(tActive(state.error));
  }, [state.error]);

  useWatchEffect(() => {
    if (!active || busy) {
      watcher.reset();
      opened.current = null;
      return;
    }
    if (opened.current?.id !== active) opened.current = { id: active, at: Date.now() };
    const rows = (useInboxStore.getState().messages[active] ?? []) as Row[];
    const messages: WatchedMessage[] = rows.map((m) => ({ id: m._id, role: m.role, timestamp: m.timestamp, content: m.content }));
    // A hidden window reads nothing new unless it is already talking: the reply waits, and is read when the window is back.
    const mayStart = (document.visibilityState === "visible" || readAloudState().phase !== "idle") && !readAloudBusy();
    const { read, recheckIn } = watcher.observe({ conversationId: active, ready: true, messages, notBefore: opened.current.at, working: turn === "open", quiet: turn === "live", canRead: mayStart });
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
  }, [active, sig, tick, busy, turn, watcher]);

  // Coming back to a window that was hidden: what waited is looked at again.
  useWatchEffect(() => {
    const back = () => document.visibilityState === "visible" && setTick((n) => n + 1);
    document.addEventListener("visibilitychange", back);
    return () => document.removeEventListener("visibilitychange", back);
  }, []);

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
