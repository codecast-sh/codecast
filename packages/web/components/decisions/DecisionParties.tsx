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
 *  escalation (always with one); else whom its owner covers for, when the
 *  person it was asked of is off today or away. Only while it is open; a settled card says its verdict. */
export function HandoffNote({ decision, className = "" }: { decision: Pick<SessionDecisionItem, "status" | "passed_to" | "escalated" | "covering_for">; className?: string }) {
  if (decision.status !== "pending") return null;
  const up = decision.escalated;
  const note = up?.note ?? decision.passed_to?.note;
  if (!note && decision.covering_for && !decision.passed_to && !up) {
    return (
      <div className={`flex items-center gap-2 text-[12px] ${className}`} data-decision-handoff="covering">
        <span className="shrink-0 px-1.5 py-0.5 rounded border border-sol-cyan/40 text-sol-cyan text-meta">covering for</span>
        <PersonChip userId={decision.covering_for} className="shrink-0 text-meta" />
      </div>
    );
  }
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
