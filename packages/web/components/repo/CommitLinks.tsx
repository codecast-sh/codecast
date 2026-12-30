// What codecast knows about a commit, as a row of pills: the session that
// wrote it, the tasks it names, and the pull request it belongs to.
//
// The same row appears on a history line and on the commit page, so a reader
// scanning history sees exactly what they would see after opening it.
import Link from "next/link";
import { GitPullRequest, Lock, MessagesSquare } from "lucide-react";
import { EntityIdPill } from "../EntityIdPill";

export type CommitJoins = {
  conversation_id?: string | null;
  // `href` is set by the public page: the share page of a public session, or
  // null for a private one, which is named but opens nowhere. Absent, the
  // session opens in the app, which is where a signed in reader may go.
  session?: { _id: string; title?: string; href?: string | null } | null;
  // Two shapes for the same thing: the history query joins the tasks and hands
  // back rows, while the single-commit query hands back the raw id array. A
  // pill resolves either, so both callers get the same row of links.
  tasks?: { _id: string; short_id?: string; title?: string }[];
  task_ids?: string[];
  pr_number?: number | null;
};

const PILL =
  "inline-flex items-center gap-1 h-[18px] px-1.5 rounded border border-sol-border/25 bg-sol-bg-alt/50 text-meta text-sol-text-muted hover:text-sol-text hover:border-sol-border/50 transition-colors max-w-[16rem] truncate";

export function CommitLinks({
  repository,
  joins,
  change = null,
  className,
}: {
  repository: string;
  joins: CommitJoins;
  /** `chg-N` of the change it landed as, on a page that shows one commit: the pill keeps the change live, so a list leaves it out. */
  change?: string | null;
  className?: string;
}) {
  const sessionId = joins.session?._id ?? joins.conversation_id ?? null;
  // One shape either way, so the pill below can read short_id without the
  // union narrowing it away.
  const tasks: NonNullable<CommitJoins["tasks"]> =
    joins.tasks ?? (joins.task_ids ?? []).map((_id) => ({ _id }));
  const prNumber = joins.pr_number ?? null;
  if (!change && !sessionId && tasks.length === 0 && prNumber === null) return null;

  return (
    <div className={`flex items-center gap-1 flex-wrap text-meta ${className ?? ""}`}>
      {change && <EntityIdPill shortId={change} type="change" />}
      {sessionId && (joins.session?.href === null ? (
        <span className={PILL} title="This session is not public">
          <Lock className="w-2.5 h-2.5 shrink-0 text-sol-text-dim" />
          <span className="truncate">{joins.session?.title || "Session"}</span>
        </span>
      ) : !joins.session?.title && joins.session?.href === undefined ? (
        // Only an id in hand (the single-commit row, a Codecast-Session
        // trailer): the entity pill resolves the title and the viewer's access.
        <EntityIdPill type="session" id={sessionId} />
      ) : (
        <Link href={joins.session?.href ?? `/conversation/${sessionId}`} className={PILL} title={joins.session?.title ?? "The session that wrote this"}>
          <MessagesSquare className="w-2.5 h-2.5 shrink-0 text-sol-yellow" />
          <span className="truncate">{joins.session?.title || "Session"}</span>
        </Link>
      ))}
      {tasks.map((task) =>
        task.short_id ? (
          <EntityIdPill key={task._id} shortId={task.short_id} type="task" />
        ) : (
          <EntityIdPill key={task._id} id={task._id} type="task" />
        ),
      )}
      {prNumber !== null && (
        <Link href={`/pr/${repository}/${prNumber}`} className={PILL} title={`Pull request #${prNumber}`}>
          <GitPullRequest className="w-2.5 h-2.5 shrink-0 text-sol-green" />#{prNumber}
        </Link>
      )}
    </div>
  );
}
