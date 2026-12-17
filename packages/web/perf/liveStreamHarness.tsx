// The live-stream workload of perf/harness.tsx, in its own file: the harness
// lends it the world's helpers (LiveLent), as it does the /priorities ones.
import type { ReactNode } from "react";
import type { Report } from "./harness";
import type { useInboxStore as Store } from "../store/inboxStore";

export type LiveLent = {
  act: (fn: () => Promise<void>) => Promise<void>;
  useInboxStore: typeof Store;
  ME: string;
  /** The instant the synthetic cache is dated from. */
  now: number;
  convId: (i: number) => string;
  /** A transcript of n exchanges for a conversation. */
  messages: (conv: string, n: number) => any[];
  /** Seeds n sessions through the feed's own path. */
  seed: (n: number) => Promise<void>;
  /** Mounts the root over this Convex client and returns its host element. */
  mount: (client: unknown) => HTMLElement;
  render: (node: ReactNode) => Promise<void>;
  measure: (action: () => Promise<void>) => Promise<Report>;
  settle: (quietMs?: number, maxMs?: number) => Promise<void>;
  until: (check: () => boolean, what: string, maxMs?: number) => Promise<void>;
};
type Bench = { run: () => Promise<Report>; reset: () => Promise<void> };

// A live session streaming into the open conversation, through the real
// Convex client (perf/convexServer): a conversation of LIVE_HISTORY messages
// on screen beside the inbox over LIVE_SESSIONS sessions, while the agent
// writes. Each run is LIVE_PUSHES pushes as the answer grows: most patch the
// streaming row in place (its text grows), every fifth appends a new row, and
// every push moves the transcript watermark and the sync log's head, the way a
// streamed write does; the log's pages carry the moving rows of the streaming
// session and of five other live sessions.
// A run reports the longest single hold of the main thread by one socket frame
// (`detail.holdMs`) and the total across the stream (`detail.holdTotalMs`).
const LIVE_SESSIONS = Number(process.env.LIVE_SESSIONS ?? 3000);
const LIVE_HISTORY = 600;
const LIVE_PUSHES = Number(process.env.LIVE_PUSHES ?? 40);
const LIVE_GAP_MS = Number(process.env.LIVE_GAP_MS ?? 100);
const LIVE_TEAM_AGENTS = 5;
export async function setupLiveStream(h: LiveLent): Promise<Bench> {
  const { act, useInboxStore, ME, now, convId, messages, measure, settle, until, render } = h;
  const [{ ConvexReactClient }, { recoveringWebSocket }, { fakeConvex }, { InboxConversation }, { SessionListPanel }] = await Promise.all([
    import("convex/react"), import("@codecast/shared/network"), import("./convexServer"),
    import("../app/inbox/QueuePageClient"), import("../components/GlobalSessionPanel"),
  ]);
  const { useSyncChangeFeed } = await import("../hooks/useSyncChangeFeed");
  function ChangeFeed() { useSyncChangeFeed(); return null; }
  await h.seed(LIVE_SESSIONS);
  const a = convId(1);
  // The server's transcript: the cached history plus what the agent writes.
  const rows = messages(a, LIVE_HISTORY);
  let logPosition = 1000;
  useInboxStore.getState().setMessages(a, rows.map((r) => ({ ...r })), { hasMoreAbove: true, initialized: true });
  const answer = (path: string, args: any) => {
    switch (path) {
      case "conversations:listMessagesTail": {
        const after = rows.filter((r) => r.timestamp > args.after_timestamp);
        const page = after.slice(0, 500);
        return { messages: page, last_timestamp: page.length ? page[page.length - 1].timestamp : null, has_more: after.length > 500 };
      }
      case "conversations:getTranscriptWatermark":
        return { message_count: rows.length, transcript_revision: 0 };
      // The sync log: one scope (the viewer's), whose head moves with each
      // write. A range read returns, as cargo, the newest fields of the
      // streaming session and of LIVE_TEAM_AGENTS other sessions whose agents
      // are writing too, as on a team where several agents run at once.
      case "syncLog:getHeads":
        return { heads: [{ scope_key: `user:${ME}`, position: logPosition, floor: 0 }] };
      case "syncLog:getRange": {
        if (args.from >= logPosition) return { actions: [], nextFrom: args.from, hasMore: false };
        const live = [a, ...Array.from({ length: LIVE_TEAM_AGENTS }, (_, k) => convId(2 + k * 7))];
        return {
          actions: live.map((id, k) => ({
            position: logPosition - live.length + k + 1, entity_type: "conversations", entity_id: id, op: "upsert",
            patch: { updated_at: now + logPosition * 1000 + k, message_count: rows.length + logPosition + k, agent_status: "working", is_idle: false, status: "active" },
          })),
          nextFrom: logPosition, hasMore: false,
        };
      }
      case "conversations:listMessages": {
        const page = rows.slice(-Number(args.paginationOpts?.numItems ?? 100)).reverse();
        return { page, isDone: false, continueCursor: "c" };
      }
      default:
        return undefined;
    }
  };
  const server = fakeConvex(answer);
  const client = new ConvexReactClient("https://perf.convex.cloud", {
    webSocketConstructor: recoveringWebSocket({ Native: server.WebSocket }),
    unsavedChangesWarning: false,
  });
  const host = h.mount(client);
  await render(
    <div>
      <ChangeFeed />
      <SessionListPanel activeSessionId={a} onSessionSelect={() => {}} />
      <InboxConversation sessionId={a} isIdle={false} autoFocusInput={false} />
    </div>,
  );
  await until(() => host.textContent!.includes(`Last line of answer ${LIVE_HISTORY - 1} in ${a.slice(-6)}`), `conversation ${a} to paint`);
  await act(async () => { await server.idle(); });
  await settle();
  if (process.env.PERF_DEBUG) console.log("subscribed:", server.subscribed().join(" "));
  let n = LIVE_HISTORY;
  let streaming: any = null;
  const step = async (i: number) => {
    if (!streaming || i % 5 === 0) {
      streaming = { _id: `${a.slice(0, 20)}m${String(n).padStart(11, "0")}`, conversation_id: a, role: "assistant", timestamp: now + n * 1000, content: `Streamed answer ${n}:` };
      n++;
      rows.push(streaming);
    } else {
      streaming = { ...streaming, content: `${streaming.content} and the sync layer folds write ${i} into one apply.` };
      rows[rows.length - 1] = streaming;
    }
    logPosition++;
    return server.push(["conversations:listMessagesTail", "conversations:getTranscriptWatermark", "syncLog:getHeads"]);
  };
  return {
    run: async () => {
      const holds: number[] = [];
      const firstFrame = server.frames.length;
      let bytes = 0;
      let last = "";
      const report = await measure(async () => {
        // Outside act(): act holds React's work until its scope ends, where a
        // browser renders a store write's subscribers in the same task.
        (globalThis as any).IS_REACT_ACT_ENVIRONMENT = false;
        try {
          for (let i = 0; i < LIVE_PUSHES; i++) {
            const out = await step(i);
            if (out) { holds.push(out.ms); bytes += out.bytes; }
            // The gap between two socket frames, in which the work the push
            // scheduled (React's scheduler, timers) runs, as in a browser.
            await new Promise((r) => setTimeout(r, LIVE_GAP_MS));
          }
          last = streaming.content;
          await server.idle();
        } finally {
          (globalThis as any).IS_REACT_ACT_ENVIRONMENT = true;
        }
        await until(() => host.textContent!.includes(last.slice(-60)), "the streamed text to paint");
        await settle();
      });
      // Every frame of the stream: the pushes and the answers to the reads
      // they caused.
      const frames = server.frames.slice(firstFrame);
      const total = frames.reduce((x, f) => x + f.ms, 0);
      report.detail.holdMs = [Math.max(...frames.map((f) => f.ms)).toFixed(1)];
      report.detail.frames = frames.filter((f) => f.ms > 5).map((f) => `${f.kind}:${f.ms.toFixed(1)}`);
      report.detail.holdTotalMs = [total.toFixed(1)];
      report.detail.holds = holds.map((h) => h.toFixed(1));
      report.detail.pushKB = [(bytes / 1024).toFixed(0)];
      return report;
    },
    reset: async () => { await settle(); },
  };
}
