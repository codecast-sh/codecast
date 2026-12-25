import type { CSSProperties, ReactNode } from "react";
import { tActive } from "@codecast/shared/i18n";
import { APP_LOOK, TRACKER_LOOK } from "../../lib/appLook";
import { ISSUE_PROVIDER_NAME, RESTRICTED_LINE, commentNotSentLine, issueSyncTitle } from "../../lib/integrations";
import { COPY_REF_ATTR } from "../../lib/copyRefs";
import { trackerName } from "../../lib/trackerLook";
import type { TaskCommentExternal, TaskExternal } from "../../store/inboxStore";
import { Plug } from "lucide-react";
import { modernPill } from "../ui/modernLook";

// An issue in its tracker, drawn as one link wherever an issue appears: the
// tracker's own logo and the issue's name, opening the issue in that tracker.
// A task's page and rows, and an issue named in a message, all draw this one.
// It needs only the tracker, the name and the address, so a surface that holds
// an issue some other way (the session above its composer) draws it the same.
//
// It sits beside the short id on every task surface, so it keeps the visual
// weight of the parent chip and stops propagation, because most of those
// surfaces are themselves clickable rows or cards. With no address (a Kaneo
// task has none: its base address is a secret) it is the same mark and name,
// and not a link.
//
// Two looks, one component. `chip` is the bordered mono chip of a task's
// surfaces. `prose` is for a message: it is a reference in running text, so
// it takes the look of the other references there (`.entity-ref--flow`),
// wraps with its sentence at the size and weight of the words around it, and
// goes quiet in minimal style as a pull request link does.

export function IssueLink({
  provider,
  label,
  url,
  size = "xs",
  className = "",
  icon = true,
  title,
  syncError = false,
  variant = "chip",
  ownWords = false,
}: {
  provider: string;
  /** What the link reads: `ENG-42`, `owner/repo#12`, or the words an author gave it
   *  (text, or the nodes of a link written with code, bold or an image in it). */
  label: ReactNode;
  url: string;
  size?: "xs" | "sm";
  className?: string;
  /** False where the list already says which tracker every row is from (it is
   *  filtered to one, or grouped by tracker): the name stands alone. */
  icon?: boolean;
  /** The hover title; the address by default, so a message's short link still shows where it goes. */
  title?: string;
  /** A task whose mirror failed to sync wears a red dot. */
  syncError?: boolean;
  variant?: "chip" | "prose";
  /** In a message, words the author gave the link: a copy takes them, where a name stands for its address. */
  ownWords?: boolean;
}) {
  const look = TRACKER_LOOK[provider];
  const Icon = look?.icon ?? Plug;
  const sm = size === "sm";
  const tracker = trackerName(provider);
  // A word label is announced whole by the link's own name. A label of nodes
  // has no string to build one from, so the tracker is said once in a hidden
  // word in front of it and the reader hears the nodes' own text after it.
  const wordLabel = typeof label === "string" || typeof label === "number";
  if (variant === "prose") {
    const proseCls = "not-prose entity-ref entity-ref--flow px-[0.2em] rounded-[0.2em] text-[1em] font-medium bg-sol-text-dim/[0.08] text-sol-text hover:bg-sol-text-dim/[0.16] transition-colors align-baseline no-underline hover:underline decoration-current/40 underline-offset-2";
    const proseBody = (
      <>
        <span className="entity-ref__icon relative flex-shrink-0 opacity-80 inline-flex items-center">
          <Icon className="w-[1em] h-[1em]" style={look ? { color: look.accent } : undefined} />
        </span>
        {!wordLabel && <span className="sr-only">{tActive("{tracker}: ", { tracker })}</span>}
        <span className="entity-ref__label">{label}</span>
      </>
    );
    if (!url) {
      return (
        <span className={proseCls} title={title ?? tracker} data-issue-link={provider}>
          {proseBody}
        </span>
      );
    }
    return (
      <a
        href={url}
        target="_blank"
        rel="noopener noreferrer"
        onClick={(e) => e.stopPropagation()}
        title={title ?? url}
        aria-label={wordLabel ? tActive("{tracker}: {issue}", { tracker, issue: String(label) }) : undefined}
        {...(ownWords ? {} : { [COPY_REF_ATTR]: url })}
        data-issue-link={provider}
        className={`${proseCls} cursor-pointer`}
      >
        {proseBody}
      </a>
    );
  }
  const body = (
    <>
      {icon && <Icon className={`${sm ? "w-3 h-3" : "w-2.5 h-2.5"} flex-shrink-0`} style={look ? { color: look.accent } : undefined} />}
      <span className="truncate">{label}</span>
      {syncError && <span className="w-1.5 h-1.5 rounded-full bg-sol-red flex-shrink-0" aria-label={tActive("Sync error")} />}
    </>
  );
  const cls = `inline-flex items-center gap-1 font-mono rounded border border-sol-border/40 text-sol-text-dim transition-colors flex-shrink-0 min-w-0 ${
    sm ? "text-xs px-1.5 py-0.5" : "text-meta px-1.5 py-0"
  } ${className} ${modernPill({}, "modern:font-mono modern:font-normal modern:hover:text-sol-text")}`;
  const style = { "--issue-accent": look?.accent } as CSSProperties;
  if (!url) {
    return (
      <span className={cls} style={style} title={title ?? tracker} data-issue-link={provider}>
        {body}
      </span>
    );
  }
  return (
    <a
      href={url}
      target="_blank"
      rel="noopener noreferrer"
      onClick={(e) => e.stopPropagation()}
      title={title ?? url}
      aria-label={wordLabel ? tActive("{tracker}: {issue}", { tracker, issue: String(label) }) : undefined}
      {...{ [COPY_REF_ATTR]: url }}
      data-issue-link={provider}
      className={`${cls} hover:text-sol-text hover:border-[var(--issue-accent)]`}
      style={style}
    >
      {body}
    </a>
  );
}

/** A synced task's issue: its identifier, the provider and sync state in the hover title. */
export function TaskIssueLink({ external, ...rest }: { external: TaskExternal; size?: "xs" | "sm"; className?: string; icon?: boolean }) {
  return <IssueLink provider={external.provider} label={external.identifier} url={external.url} title={issueSyncTitle(external)} syncError={!!external.last_error} {...rest} />;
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
