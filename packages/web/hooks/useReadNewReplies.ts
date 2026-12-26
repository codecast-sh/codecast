// Follows one conversation and says which new reply to read aloud, by the one
// rule web and phone share (shared/contracts/readAloudReply). The caller mounts
// it only while the person's switch is on and the conversation is open, so a
// person who did not turn it on pays for none of it: no store subscription, no
// timer. It reads the tail of the conversation (a signature of it wakes the
// effect, never the rows), the turn's facts (useReplyFacts) and the gates the
// caller holds (shown and in front, a microphone open, a read going, and
// another window's read), and calls `read` once per reply that may be read now.
//
// Only the person's own sessions are followed. A teammate's row is made once, on
// open, without an agent status, and nothing refreshes it, so its turn would
// always look over. The speaker on a message still reads a teammate's reply.
import { useState } from "react";
import { speakableText } from "@codecast/shared/contracts/readAloud";
import { createReplyWatcher, type ReplyFacts, type WatchedMessage } from "@codecast/shared/contracts/readAloudReply";
import { isForeignRow, useInboxStore, type InboxSession } from "../store/inboxStore";
import { tailSig, type Row } from "../lib/readAloud/tailSig";
import { useReplyFacts } from "./useReplyFacts";
import { useWatchEffect } from "./useWatchEffect";

/** How many of the conversation's last rows the watcher looks at: only the newest reply is ever read. */
const TAIL_ROWS = 12;

/** What the caller knows and the rule cannot: all of them are plain values, so the effect is woken by a change in one. */
export type ReplyGates = Pick<ReplyFacts, "visible" | "microphone" | "playing"> & {
  /** Another window's read is playing, asked when the rule looks (it has no event: the rule looks again soon). */
  otherWindow?: () => boolean;
};

export type NewReply = { messageId: string; text: string; content: string | undefined };

export function useReadNewReplies(conversationId: string, gates: ReplyGates, read: (reply: NewReply) => void): void {
  const turn = useReplyFacts(conversationId);
  const sig = useInboxStore((s) => tailSig(s.messages[conversationId] as Row[] | undefined));
  // The conversation stands in for a session that has no row here. With neither, nothing says whose it is.
  const own = useInboxStore((s) => {
    const row = (s.sessions[conversationId] ?? s.conversations[conversationId]) as InboxSession | undefined;
    const me = s.currentUser?._id;
    return !!row && !!me && !isForeignRow(row, me);
  });
  const [tick, setTick] = useState(0);
  const [watcher] = useState(() => createReplyWatcher({ speakable: (c) => speakableText(c).length > 0 }));

  useWatchEffect(() => {
    const rows = useInboxStore.getState().messages[conversationId] as Row[] | undefined;
    const tail = (rows ?? []).slice(-TAIL_ROWS);
    const messages: WatchedMessage[] = tail.map((m) => ({ id: m._id, role: m.role, timestamp: m.timestamp, content: m.content, toolCall: !!m.tool_calls?.length }));
    const { visible, microphone, playing, otherWindow } = gates;
    const { read: ids, recheckIn } = watcher.observe({
      conversationId,
      ready: rows !== undefined && own,
      messages,
      facts: { ...turn, visible, microphone, playing, otherWindow: otherWindow?.() ?? false },
    });
    for (const id of ids) {
      const row = tail.find((m) => m._id === id);
      if (row) read({ messageId: id, text: speakableText(row.content), content: row.content });
    }
    if (recheckIn == null) return;
    const h = setTimeout(() => setTick((n) => n + 1), recheckIn + 20);
    return () => clearTimeout(h);
    // `read` and `otherWindow` are read when the effect runs, and wake nothing.
  }, [conversationId, sig, own, tick, turn, gates.visible, gates.microphone, gates.playing, watcher]);
}
