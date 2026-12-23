import type { CSSProperties } from "react";
import { APP_LOOK, ISSUE_PROVIDER_NAME, commentNotSentLine, issueSyncTitle, RESTRICTED_LINE } from "../../lib/integrations";
import type { TaskCommentExternal, TaskExternal } from "../../store/inboxStore";
import { modernPill } from "../ui/modernLook";

// The provider identity of a task backed by a Linear or GitHub issue
// (docs/architecture/issue-sync.md S1.1): glyph + identifier as an external
// link. It sits beside the short id on every task surface, so it keeps the
// visual weight of the parent chip and stops propagation, because most of
// those surfaces are themselves clickable rows or cards.
//
// It shows the identifier and nothing else. How fresh the mirror is belongs to
// the task page's property card, which has the room to say it once; repeating
// it here would print the same timestamp twice on the same screen. The hover
// title carries the provider, the sync time and the error for the surfaces
// that have no room at all.

export function IssueLink({
  external,
  size = "xs",
  className = "",
}: {
  external: TaskExternal;
  size?: "xs" | "sm";
  className?: string;
}) {
  const look = APP_LOOK[external.provider];
  const Icon = look.icon;
  const sm = size === "sm";
  return (
    <a
      href={external.url}
      target="_blank"
      rel="noopener noreferrer"
      onClick={(e) => e.stopPropagation()}
      title={issueSyncTitle(external)}
      className={`inline-flex items-center gap-1 font-mono rounded border border-sol-border/40 text-sol-text-dim hover:text-sol-text hover:border-[var(--issue-accent)] transition-colors flex-shrink-0 min-w-0 ${
        sm ? "text-xs px-1.5 py-0.5" : "text-meta px-1.5 py-0"
      } ${className} ${modernPill({}, "modern:font-mono modern:font-normal modern:hover:text-sol-text")}`}
      style={{ "--issue-accent": look.accent } as CSSProperties}
    >
      <Icon className={`${sm ? "w-3 h-3" : "w-2.5 h-2.5"} flex-shrink-0`} style={{ color: look.accent }} />
      <span className="truncate">{external.identifier}</span>
      {external.last_error && (
        <span className="w-1.5 h-1.5 rounded-full bg-sol-red flex-shrink-0" aria-label="Sync error" />
      )}
    </a>
  );
}

/** One short line for a task whose Jira issue sits under a security level:
 *  what a person writes here stays here (S14). Nothing when not restricted. */
export function RestrictedFact({ external, className = "" }: { external: TaskExternal; className?: string }) {
  if (!external.restricted) return null;
  return (
    <span className={`inline-flex items-center text-meta text-sol-text-dim ${className}`} title="Restricted in Jira. Edits stay in Codecast and are not sent.">
      {RESTRICTED_LINE}
    </span>
  );
}

/** "from Linear" / "from GitHub": the comment was pulled from, or pushed to,
 *  the provider (issue-sync S1.2). Links to the provider comment when it has
 *  a url of its own. */
export function CommentProvenance({ external }: { external: TaskCommentExternal }) {
  if (external.not_sent) {
    return (
      <span className="inline-flex items-center text-meta text-sol-text-dim flex-shrink-0" title="Written in Codecast only">
        {commentNotSentLine(external.provider)}
      </span>
    );
  }
  const look = APP_LOOK[external.provider];
  const Icon = look.icon;
  const label = `from ${ISSUE_PROVIDER_NAME[external.provider]}`;
  const inner = (
    <>
      <Icon className="w-2.5 h-2.5 flex-shrink-0" style={{ color: look.accent }} />
      {label}
    </>
  );
  const cls = "inline-flex items-center gap-1 text-meta text-sol-text-dim flex-shrink-0";
  const title = external.author ? `${label}, by ${external.author}` : label;
  return external.url ? (
    <a href={external.url} target="_blank" rel="noopener noreferrer" className={`${cls} hover:text-sol-text`} title={title} onClick={(e) => e.stopPropagation()}>
      {inner}
    </a>
  ) : (
    <span className={cls} title={title}>{inner}</span>
  );
}
