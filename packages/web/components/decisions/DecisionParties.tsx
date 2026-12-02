"use client";
import Link from "next/link";
import { ArrowUp, CornerDownRight } from "lucide-react";
import { useTrackedStore, getProjectName, type SessionDecisionItem } from "../../store/inboxStore";
import { resolveAssigneeInfo } from "../../lib/liveEntities";
import { Avatar } from "../tasks/TaskCommentStream";
import { useJumpToDecisionAsk } from "../../hooks/useJumpToDecisionAsk";
import { isHumanOnlyCategory } from "@codecast/convex/convex/lib/decisionCategory";
import { SessionGlyph } from "../identity";
import { identityRowOf } from "../../lib/sessionIdentity";
import { categoryMeaning } from "../../lib/decisionCategory";
import { askingSessionDeps } from "./askingSessionDeps";
import { askingSessionName } from "../../lib/decisionLinks";
import { objectHref } from "../../lib/entityLinks";
import { teamMembersOf } from "../../lib/activeTeam";
import { isPriorityCard } from "@codecast/shared/contracts/priorityCard";
import { ACTIVE_AGENT_STATUSES } from "@codecast/shared/contracts";

// Who is in a decision: the session that asked, the person who holds it, and
// what its category means. One rendering for the queue card and the document
// page, so the same question never introduces its parties two ways.

/** The asking session's store row, as far as the line draws it. */
export type AskingSessionRow = { _id?: string; title?: string; project_path?: string; status?: string; [key: string]: unknown };

type AskingDecision = Pick<SessionDecisionItem, "conversation_id" | "_id" | "question" | "session_title" | "project_path" | "priority_card">;

/** The asking session as one line: a live dot, its name, its project. The
 *  name comes from the store row when the session is cached, else the row's
 *  own copy, which the server refreshes from the conversation on every read.
 *  Clicking scrolls the thread to the ask itself. */
export function AskingSession({
  decision,
  wrap,
  className = "",
}: {
  decision: AskingDecision;
  wrap?: boolean;
  className?: string;
}) {
  const s = useTrackedStore(askingSessionDeps(decision.conversation_id));
  const jumpToAsk = useJumpToDecisionAsk(decision.conversation_id, decision._id, decision.question);
  return <AskingSessionView decision={decision} session={s.sessions[decision.conversation_id]} onJumpToAsk={jumpToAsk} wrap={wrap} className={className} />;
}

/** The asking-session line drawn from props: the session's row (absent when
 *  the store has never seen it) and what a plain click on its name does. */
export function AskingSessionView({
  decision,
  session,
  onJumpToAsk,
  omitRef,
  label,
  wrap = false,
  className = "",
}: {
  decision: AskingDecision;
  session?: AskingSessionRow;
  onJumpToAsk: () => void;
  /** An id the card already shows in its own chip (a change card's task),
   *  dropped from the name so the header never says it twice. */
  omitRef?: string;
  /** Plain words in place of the session's face, live dot, title and
   *  project (a change card names the line, not its build session, whose
   *  title is a station name); the click still jumps to the ask. */
  label?: string;
  /** The title wraps instead of cutting off: a line of prose (the decision's facts) has room below it, a header row has not. */
  wrap?: boolean;
  className?: string;
}) {
  // A priority card is its person's, not the question of the session it sits in (isPriorityCard): no session, no link to it.
  if (isPriorityCard(decision)) return null;
  const fullTitle = session?.title || decision.session_title;
  const title = askingSessionName(fullTitle, omitRef);
  const project = session?.project_path || decision.project_path;
  const live = session?.status === "running" || session?.status === "working";
  return (
    <span className={`${wrap ? "[&>*+*]:ml-1.5" : "inline-flex items-center gap-1.5 min-w-0"} ${className}`} data-asking-session={decision.conversation_id}>
      {/* Who is asking (session-characters.md S3), then whether it is live. */}
      {!label && <SessionGlyph row={session ? identityRowOf(session as any) : null} size={14} className={wrap ? "inline-flex align-[-2px]" : "shrink-0"} />}
      {!label && <span className={`${wrap ? "inline-block align-middle " : ""}w-1.5 h-1.5 shrink-0 rounded-full ${live ? "bg-sol-green" : "bg-sol-text-dim"}`} title={live ? "The asking session is running" : "The asking session is idle"} aria-label={live ? "running" : "idle"} />}
      <Link
        href={`/conversation/${decision.conversation_id}`}
        className={`${wrap ? "[overflow-wrap:anywhere]" : "truncate"} text-sol-text-muted hover:text-sol-blue transition-colors`}
        title={fullTitle && !label ? `${fullTitle}: go to the ask in the conversation` : "Go to the ask in the conversation"}
        onClick={(e) => {
          if (e.metaKey || e.ctrlKey || e.shiftKey || e.altKey || e.button !== 0) return;
          e.preventDefault();
          void onJumpToAsk();
        }}
      >
        {label || title || "a session with no name yet"}
      </Link>
      {project && !label && <span className={`${wrap ? "" : "truncate "}text-sol-text-dim`}>in {getProjectName(project)}</span>}
    </span>
  );
}

/** A person, with their face, linked to their profile when we know their
 *  handle. The roster is the source: a teammate who changed their name or
 *  picture shows the new one on every decision at once. */
export function PersonChip({
  userId,
  fallbackName,
  fallbackImage,
  className = "",
}: {
  userId?: string;
  fallbackName?: string;
  fallbackImage?: string;
  className?: string;
}) {
  const s = useTrackedStore([(st) => teamMembersOf(st)?.length, (st) => (st as any).currentUser?._id]);
  const info = resolveAssigneeInfo(
    userId,
    fallbackName ? { name: fallbackName, image: fallbackImage } : null,
    teamMembersOf(s) as any,
    (s as any).currentUser,
  );
  const name = info?.name ?? fallbackName;
  if (!name) return null;
  const handle = (info as any)?.github_username as string | undefined;
  const body = (
    <span className={`inline-flex items-center gap-1.5 min-w-0 ${handle ? "hover:opacity-80" : ""} ${className}`}>
      <Avatar name={name} image={info?.image ?? fallbackImage} />
      <span className="truncate text-sol-text">{name}</span>
    </span>
  );
  return handle ? <Link href={objectHref("person", handle)} title={`${name}'s profile`}>{body}</Link> : body;
}

/** Everyone holding the decision right now: the people it was asked of, or
 *  the role that holds it under a grant. */
export function HolderLine({
  people,
  roleName,
  className = "",
}: {
  people: Array<{ _id: string; name: string; avatar_url?: string }>;
  roleName?: string;
  className?: string;
}) {
  if (roleName) return <span className={className}>{roleName} <span className="text-sol-text-dim">holds it under a grant</span></span>;
  if (people.length === 0) return <span className={`text-sol-text-dim ${className}`}>its people</span>;
  return (
    <span className={`inline-flex items-center gap-3 flex-wrap ${className}`}>
      {people.map((u) => <PersonChip key={u._id} userId={u._id} fallbackName={u.name} fallbackImage={u.avatar_url} />)}
    </span>
  );
}

export function CategoryNote({
  category,
  proposed,
  className = "",
}: {
  category?: string;
  proposed?: string;
  className?: string;
}) {
  const unset = !category || category === "unknown";
  // Whether the asker's proposal survived: the server sets a card that runs a
  // command to access and a proposal outside the vocabulary to unknown, a run's
  // card is only tightened, and a gate sets the card it adopts.
  const overridden = !!proposed && !!category && proposed !== category;
  return (
    <span className={`inline-flex items-center gap-1.5 flex-wrap ${className}`} data-decision-category={category ?? "unknown"}>
      {!unset && (
        <span className={`px-1.5 py-0.5 rounded border ${isHumanOnlyCategory(category) ? "border-sol-red/30 text-sol-red" : "border-sol-green/30 text-sol-green"}`}>
          {category}
        </span>
      )}
      <span className="text-sol-text-dim">
        {categoryMeaning(category)}
        {overridden && ` · the asker proposed ${proposed}`}
      </span>
    </span>
  );
}


/** Why it reached its owner, in the sender's words: a pass with a note, or an
 *  escalation (always with one). Only while it is open; a settled card says its verdict. */
export function HandoffNote({ decision, className = "" }: { decision: Pick<SessionDecisionItem, "status" | "passed_to" | "escalated">; className?: string }) {
  if (decision.status !== "pending") return null;
  const up = decision.escalated;
  const note = up?.note ?? decision.passed_to?.note;
  if (!note) return null;
  const by = up?.by ?? decision.passed_to?.by;
  const Icon = up ? ArrowUp : CornerDownRight;
  return (
    <div className={`flex items-start gap-2 text-[12px] ${className}`} data-decision-handoff={up ? "escalated" : "passed"}>
      <span className={`shrink-0 inline-flex items-center gap-1 px-1.5 py-0.5 rounded border text-meta ${up ? "border-sol-orange/40 text-sol-orange" : "border-sol-border text-sol-text-muted"}`}>
        <Icon className="w-3 h-3" aria-hidden />{up ? "escalated" : "passed"}
      </span>
      {by && <PersonChip userId={by} className="shrink-0 text-meta" />}
      <span className="min-w-0 text-sol-text [overflow-wrap:anywhere] whitespace-pre-wrap">{note}</span>
    </div>
  );
}

/** What the asking agent is doing now, in a word: live, parked on a person, or settled. */
export function askerStatusWords(status: string | undefined): { words: string; live: boolean } {
  if (status === "running" || (status && ACTIVE_AGENT_STATUSES.has(status))) return { words: "Running now", live: true };
  if (status === "permission_blocked") return { words: "Waiting on a permission", live: false };
  if (status === "done") return { words: "Done", live: false };
  if (status === "dormant") return { words: "Dormant", live: false };
  if (status === "stopped") return { words: "Stopped", live: false };
  if (status === "hibernated") return { words: "Parked", live: false };
  return { words: "Idle", live: false };
}

/** Whether the answer reached the asker. A run's card is the server's to
 *  deliver (the run takes it as its gate, or gets the message), a silent card
 *  delivers nothing, and otherwise the answer is a queued message: still
 *  pending on the session, or taken once the session moved after it. */
export function answerDeliveryWords(
  decision: Pick<SessionDecisionItem, "status" | "silent" | "workflow_run_id" | "resolved_at">,
  session: AskingSessionRow | undefined,
  live: boolean,
): string | null {
  if (decision.status !== "answered" || decision.silent || !session) return null;
  if (decision.workflow_run_id) return "its run took your answer";
  if (session.has_pending) return "your answer is waiting to be delivered";
  if (live || Number(session.updated_at ?? 0) >= Number(decision.resolved_at ?? Infinity)) return "it received your answer";
  return "your answer is waiting to be delivered";
}

/** The asking session after an answer: a way into it, what it is doing now
 *  (its live status and pinned state), and whether the answer reached it, so
 *  the decision page is enough to finish the job (ct-104834). */
export function AskerAfterAnswer({ decision, className = "" }: { decision: AskingDecision & Pick<SessionDecisionItem, "status" | "silent" | "workflow_run_id" | "resolved_at">; className?: string }) {
  const id = decision.conversation_id;
  const s = useTrackedStore([
    ...askingSessionDeps(id),
    (st) => st.sessions[id]?.agent_status,
    (st) => st.sessions[id]?.has_pending,
    (st) => st.sessions[id]?.updated_at,
    (st) => st.sessions[id]?.thread_state,
  ]);
  const jumpToAsk = useJumpToDecisionAsk(id, decision._id, decision.question);
  if (isPriorityCard(decision)) return null;
  const session = s.sessions[id] as AskingSessionRow | undefined;
  const { words, live } = askerStatusWords((session?.agent_status as string | undefined) || session?.status);
  const delivery = answerDeliveryWords(decision, session, live);
  const pinned = typeof session?.thread_state === "string" ? session.thread_state.split("\n")[0] : "";
  return (
    <div className={`mt-3 flex flex-col gap-1 text-[12.5px] ${className}`} data-asker-after-answer={live ? "live" : "settled"}>
      <AskingSessionView decision={decision} session={session} onJumpToAsk={jumpToAsk} />
      {session && (
        <div className="text-sol-text-muted">
          <span className={live ? "text-sol-green" : "text-sol-text"}>{words}</span>
          {delivery && <span className="text-sol-text-dim"> · {delivery}</span>}
        </div>
      )}
      {pinned && <div className="text-sol-text-dim [overflow-wrap:anywhere]">{pinned}</div>}
    </div>
  );
}
