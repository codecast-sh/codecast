"use client";
// A decision's team thread (ct-74449, convex decisionThread.ts), drawn by the
// shared comment components (components/comments): replies, @mentions of
// people, roles and sessions, edit and delete your own, markdown with pills
// and pasted images, drafts that survive navigation, resolve, and the reader's
// unread line. Comments are for people. The line page's Talk panel opens the
// block in ask mode, where the words reach the decision's session and its
// answer fills a placeholder here. The same block sits on the decision page,
// the queue card, the change card and the Threads page.
import { Suspense, useMemo, useRef, useState, type ComponentType } from "react";
import { MessageSquare } from "lucide-react";
import { useWatchEffect } from "../../hooks/useWatchEffect";
import { useInboxStore } from "../../store/inboxStore";
import { DecisionThreadFeed, useDecisionComments, useDecisionThreadReadAt, useDecisionThreadUnread } from "../../hooks/useDecisionThread";
import { askDecisionSession, decisionThreadComments, discussDecision, markDecisionThreadRead, newDecisionCommentId, sendDecisionComment } from "../../lib/decisionThread";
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

/** `open`/`onOpenChange` let a page own the trigger (the decision page's
 *  button by its status); `bare` then drops the block's own trigger.
 *  `askerName` names the session when it is the one that asked, where the
 *  surface calls it by what it is (a line run's session is titled after its
 *  pipeline step). `compact` (a card) leaves the thread unread until the
 *  person opens it; elsewhere showing it reads it. `askFirst` sends every
 *  comment to the session as well (a surface whose point is talking to it). */
export function DecisionDiscussion({ decisionId, compact = false, className, open: openProp, onOpenChange, bare = false, askerName, askFirst = false }: { decisionId: string; compact?: boolean; className?: string; open?: boolean; onOpenChange?: (open: boolean) => void; bare?: boolean; askerName?: string; askFirst?: boolean }) {
  const [openOwn, setOpenOwn] = useState(false);
  const open = openProp ?? openOwn;
  const setOpen = (o: boolean) => { setOpenOwn(o); onOpenChange?.(o); };

  const unread = useDecisionThreadUnread(decisionId);
  const rows = useDecisionComments(decisionId);
  // A card whose thread holds nothing subscribes nothing until it is opened.
  const feed = <DecisionThreadFeed decisionId={decisionId} enabled={open || rows.length > 0 || unread > 0 || !compact} />;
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
  const reading = open || !compact;
  useWatchEffect(() => { if (reading && unread > 0 && rows.length > 0) markDecisionThreadRead(decisionId); }, [reading, unread, rows.length, decisionId]);

  const name = (owner?.via === "asker" && askerName) || owner?.name || "the session that asked";
  const ask = askFirst ? () => { void askDecisionSession(decisionId).then(refusedToast); } : undefined;

  const shown = open || comments.length > 0;
  const Thread = (LoadedThread ?? LazyThread) as ThreadComponent;
  if (!shown) {
    if (bare) return <>{feed}</>;
    return (<>
      {feed}
      <div className={cn("flex flex-wrap items-center gap-2", className)} data-decision-discussion onClick={(e) => e.stopPropagation()}>
        <button type="button" onClick={() => setOpen(true)} className="inline-flex items-center gap-1.5 rounded-md px-1.5 py-0.5 text-[12.5px] text-sol-text-muted hover:bg-sol-bg-alt hover:text-sol-text transition-colors" data-discuss-button>
          <MessageSquare className="h-3.5 w-3.5" />Comment
        </button>
      </div>
    </>);
  }

  return (<>
    {feed}
    <section className={cn("decision-discussion", className)} data-decision-discussion data-decision-thread onClick={(e) => e.stopPropagation()}>
      <Suspense fallback={null}>
        <Thread
          thread={thread}
          conversationId={sessionId}
          variant="global"
          authed={!!me}
          canWrite={open || !compact}
          currentUserId={me}
          composerAutoFocus={open}
          scopeKey={`decision:${decisionId}`}
          mentionTeamId={teamId}
          placeholder={askFirst ? `Ask ${name}…` : "Comment for the team"}
          readAt={frozenReadAt.current}
          onAdd={async ({ content, parentCommentId }) => {
            const parent = parentCommentId?.startsWith("dcstub-") ? undefined : parentCommentId;
            refusedToast(askFirst ? await discussDecision(decisionId, content, parent) : await sendDecisionComment(decisionId, content, newDecisionCommentId(), parent));
          }}
          onEdit={(commentId, content) => { void useInboxStore.getState().editDecisionComment(commentId, content).then((r: any) => refusedToast(r?.error ?? null)); }}
          onDelete={(commentId) => { void useInboxStore.getState().deleteDecisionComment(commentId).then((r: any) => refusedToast(r?.error ?? null)); }}
          onAskAgent={ask}
          pingAgent={false}
          onResolve={(resolved) => useInboxStore.getState().resolveDecisionThread(decisionId, resolved)}
        />
      </Suspense>
      {compact && !open && (
        <button type="button" onClick={() => setOpen(true)} className="mt-1 inline-flex items-center gap-1.5 rounded-md px-1.5 py-0.5 text-[12.5px] text-sol-text-muted hover:bg-sol-bg-alt hover:text-sol-text transition-colors" data-discuss-button>
          <MessageSquare className="h-3.5 w-3.5" />Comment
        </button>
      )}
    </section>
  </>);
}

