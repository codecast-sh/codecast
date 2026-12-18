"use client";
// A decision's thread with the session that owns it (ct-74449, convex
// decisionThread.ts), drawn by the shared comment components
// (components/comments): replies, @mentions of people, roles and sessions,
// edit and delete your own, markdown with pills and pasted images, drafts that
// survive navigation, resolve, and the reader's unread line. Talking to the
// session is a primary way to answer any decision, so the box is always open
// on every surface that shows one: the decision page, the queue card, the
// change card, a run's page, the line's Talk panel and the Threads page. Every
// message reaches the session, and its reply fills a placeholder under it.
import { Suspense, useMemo, useRef, useState, type ComponentType } from "react";
import { MessagesSquare } from "lucide-react";
import { useWatchEffect } from "../../hooks/useWatchEffect";
import { useT } from "../../hooks/useI18n";
import { useInboxStore } from "../../store/inboxStore";
import { useDecisionComments, useDecisionThreadFeed, useDecisionThreadReadAt, useDecisionThreadUnread } from "../../hooks/useDecisionThread";
import { askDecisionSession, decisionThreadComments, discussDecision, markDecisionThreadRead } from "../../lib/decisionThread";
import { isThreadResolved, type CommentThread as ThreadModel } from "../../lib/commentThread";
import { cn } from "../../lib/utils";
import { toast } from "sonner";
import { lazyNamed } from "../../lib/lazyNamed";

const refusedToast = (why: string | null) => { if (why) toast.error(why); };

// The shared thread reaches the composer, and the composer the markdown the
// decision card is drawn inside (entity cards render decision cards), so a
// static import here closes an import cycle. It loads beside this module and
// is held once loaded, so only the very first paint can wait on it.
type ThreadComponent = typeof import("../comments/CommentThread").CommentThread;
let LoadedThread: ThreadComponent | null = null;
// Vite resolves a cancelled stale-chunk preload with undefined (lib/lazyNamed.ts).
const threadModule = import("../comments/CommentThread").then((m) => { LoadedThread = m?.CommentThread ?? null; return m; });
const LazyThread = lazyNamed(() => threadModule as Promise<{ CommentThread: ComponentType<any> }>, "CommentThread");

/** `open` focuses the box (a surface the person opened to talk). `askerName`
 *  names the session when it is the one that asked, where the surface calls it
 *  by what it is (a line run's session is titled after its pipeline step).
 *  `compact` (a card) leaves the thread unread until the person moves into
 *  its box; elsewhere showing it reads it. `title: false` drops the "Talk to" line
 *  where the surface heads the block itself. */
export function DecisionDiscussion({ decisionId, compact = false, className, open = false, askerName, title = true }: { decisionId: string; compact?: boolean; className?: string; open?: boolean; askerName?: string; title?: boolean }) {
  const t = useT();
  const [engaged, setEngaged] = useState(false);
  const unread = useDecisionThreadUnread(decisionId);
  const rows = useDecisionComments(decisionId);
  // A card whose thread holds nothing subscribes nothing until the person moves into it.
  useDecisionThreadFeed(decisionId, open || engaged || rows.length > 0 || unread > 0 || !compact);
  const owner = useInboxStore((s) => s.decisionThreads[decisionId]?.owner ?? null);
  const askingConversation = useInboxStore((s) => (s.sessionDecisions[decisionId] as { conversation_id?: string } | undefined)?.conversation_id);
  const sessionId = owner?.conversation_id ?? askingConversation ?? "";
  const teamId = useInboxStore((s) => (s.sessions[sessionId] as { team_id?: string } | undefined)?.team_id);
  const me = useInboxStore((s) => (s.currentUser as { _id?: string } | null | undefined)?._id);

  const comments = useMemo(() => decisionThreadComments(rows, sessionId), [rows, sessionId]);
  const thread: ThreadModel = useMemo(() => ({
    key: `decision:${decisionId}`,
    comments,
    lastActivity: comments.length ? comments[comments.length - 1].created_at : 0,
    resolved: isThreadResolved(comments),
  }), [comments, decisionId]);

  // Where the news started when the thread was first drawn, so marking it read leaves the line in place.
  const readAt = useDecisionThreadReadAt(decisionId);
  const frozenReadAt = useRef<number | undefined>(undefined);
  if (frozenReadAt.current === undefined && (rows.length > 0 || unread > 0)) frozenReadAt.current = unread > 0 ? readAt : Number.MAX_SAFE_INTEGER;
  const reading = open || engaged || !compact;
  useWatchEffect(() => { if (reading && unread > 0 && rows.length > 0) markDecisionThreadRead(decisionId); }, [reading, unread, rows.length, decisionId]);

  const name = (owner?.via === "asker" && askerName) || owner?.name || "the session that asked";
  const ask = () => { void askDecisionSession(decisionId).then(refusedToast); };
  const Thread = (LoadedThread ?? LazyThread) as ThreadComponent;

  return (
    <section className={cn("decision-discussion", className)} data-decision-discussion data-decision-thread onClick={(e) => e.stopPropagation()} onFocusCapture={() => { if (!engaged) setEngaged(true); }}>
      {title && (
        <div className="mb-1.5 flex items-center gap-1.5 text-[13px] font-medium text-sol-text" data-decision-talk-title>
          <MessagesSquare className="h-3.5 w-3.5 text-sol-blue" />{t("Talk to {name}", { name })}
        </div>
      )}
      <Suspense fallback={null}>
        <Thread
          thread={thread}
          conversationId={sessionId}
          variant="global"
          authed={!!me}
          canWrite
          currentUserId={me}
          composerAutoFocus={open}
          // A card's box announces presence once someone is in it or the thread has words, as its feed does.
          composerPresence={open || engaged || rows.length > 0 || !compact}
          scopeKey={`decision:${decisionId}`}
          mentionTeamId={teamId}
          placeholder={t("Message {name}…", { name })}
          readAt={frozenReadAt.current}
          onAdd={async ({ content, parentCommentId }) => {
            const parent = parentCommentId?.startsWith("dcstub-") ? undefined : parentCommentId;
            refusedToast(await discussDecision(decisionId, content, parent));
          }}
          onEdit={(commentId, content) => { void useInboxStore.getState().editDecisionComment(commentId, content).then((r: any) => refusedToast(r?.error ?? null)); }}
          onDelete={(commentId) => { void useInboxStore.getState().deleteDecisionComment(commentId).then((r: any) => refusedToast(r?.error ?? null)); }}
          onAskAgent={ask}
          pingAgent={false}
          onResolve={(resolved) => useInboxStore.getState().resolveDecisionThread(decisionId, resolved)}
        />
      </Suspense>
    </section>
  );
}

