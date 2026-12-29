// One row for a day's events on one thread of work: a pull request, a
// branch, or one person's run of commits across branches. The feed shows the thread as a sentence of counts ("3 checks failed
// · merges cleanly · PR updated · rebased") with the pills the members share,
// and opens into the member rows on a click. A thread with a single event is
// that event's own row, so a quiet day reads exactly as before.
import React, { useMemo, useState } from "react";
import { ChevronRight } from "lucide-react";
import { useCoarseNow } from "../../hooks/useCoarseNow";
import { relTimeShort, formatDateFull } from "../../lib/utils";
import {
  accentSoft,
  accentVar,
  externalEventRowToExternalEvent,
  externalEventStyle,
  type ExternalEventGroup,
  type ExternalEventPhrase,
} from "../../lib/externalEvents";
import { AccentWord, ActorFace, EventRefPills, ExternalEventRow } from "./ExternalEventRow";

const MAX_FACES = 3;

export function ExternalEventGroupRow({
  group,
  density = "feed",
  open: openProp,
  onToggle,
  renderMember,
  onNavigate,
  className = "",
}: {
  group: ExternalEventGroup;
  /** A transcript reads down the page: one line, its members oldest first. */
  density?: "feed" | "transcript";
  /** Set with onToggle by a surface that keeps the open state itself. */
  open?: boolean;
  onToggle?: () => void;
  /** Draws a member that has a card of its own; the rest are event rows. */
  renderMember?: (id: string) => React.ReactNode;
  onNavigate?: (path: string) => void;
  className?: string;
}) {
  const now = useCoarseNow(60_000);
  const [openHere, setOpenHere] = useState(false);
  const open = openProp ?? openHere;
  const toggle = onToggle ?? (() => setOpenHere((v) => !v));
  const transcript = density === "transcript";
  const events = useMemo(() => group.events.map(externalEventRowToExternalEvent), [group.events]);

  if (events.length === 1) {
    return <ExternalEventRow event={events[0]} density={density} onNavigate={onNavigate} className={className} />;
  }

  const lead = group.phrases[0];
  // The rail wears the color of the phrase that leads: red for failures,
  // green for a clean merge, and the ordinary blue of moving code otherwise.
  const leadKind = lead.kind === "pr_check_failed" ? "pr_check" : lead.kind;
  const style = externalEventStyle(leadKind);
  const accent = lead.accent ?? style.accent;
  const Icon = style.icon;

  const actors = uniqueBy(events.map((e) => e.actor).filter(Boolean), (a) => a!.login ?? a!.user_id ?? a!.name ?? "");
  const sessions = uniqueBy(events.map((e) => e.refs.session_id).filter((id): id is string => !!id), (id) => id);
  const pr = events.find((e) => e.refs.pr)?.refs.pr;
  const commits = uniqueBy(events.map((e) => e.refs.commit).filter((c) => !!c), (c) => c!.sha);
  // A run across worktrees names how many branches it touched; one branch names itself.
  const branches = uniqueBy(group.events.map((e) => e.branch).filter((b): b is string => !!b), (b) => b);
  const branch = branches.length > 1 ? `${branches.length} branches` : branches[0];
  const prs = uniqueBy(group.events.filter((e) => e.pr_number !== undefined), (e) => `${e.repository}#${e.pr_number}`);
  const prLabel = prs.length > 1 ? `${prs.length} PRs` : prs.length ? `#${prs[0].pr_number}` : null;
  // A transcript line says what needs acting on, then names the change, then counts the rest.
  const urgent = group.phrases.filter((p) => p.accent === "red");
  const named = group.phrases.find((p) => p.title) ?? (urgent.length ? undefined : lead);
  const first = [...urgent, ...(named ? [named] : [])];
  const newest = events[0];
  const oldest = events[events.length - 1];

  const phrase = (p: ExternalEventPhrase) =>
    p.accent ? (
      <AccentWord accent={p.accent}>{p.text}</AccentWord>
    ) : p.title ? (
      <>
        <span className="text-sol-text-dim flex-shrink-0">{externalEventStyle(p.kind).verb}</span>
        <span className="text-sol-text truncate min-w-0" title={p.title}>{p.title}</span>
        {p.count > 1 ? <span className="text-sol-text-dim tabular-nums flex-shrink-0">×{p.count}</span> : null}
      </>
    ) : (
      <span className={`text-sol-text ${transcript ? "truncate min-w-0" : ""}`}>{p.text}</span>
    );

  return (
    <div className={`group relative ${className}`} data-event-group={group.key}>
      <div
        role="button"
        tabIndex={0}
        aria-expanded={open}
        onClick={toggle}
        onKeyDown={(e) => {
          if (e.key === "Enter" || e.key === " ") {
            e.preventDefault();
            toggle();
          }
        }}
        className="flex items-start gap-2 px-1 py-1 rounded outline-none cursor-pointer focus-visible:ring-1 focus-visible:ring-sol-blue/50 hover:bg-sol-bg-alt/30 transition-colors"
      >
        <span
          className="mt-[1px] w-[17px] h-[17px] rounded-full flex items-center justify-center flex-shrink-0 border"
          style={{ background: accentSoft(accent), borderColor: accentSoft(accent, 40) }}
        >
          <Icon className="w-2.5 h-2.5" style={{ color: accentVar(accent) }} />
        </span>

        <div className="flex-1 min-w-0">
          <div className={`flex items-baseline gap-1.5 text-meta leading-5 ${transcript ? "" : "flex-wrap"}`}>
            {actors.length > 0 ? (
              <span className="inline-flex items-center flex-shrink-0 self-center">
                <span className="inline-flex items-center -space-x-1">
                  {actors.slice(0, MAX_FACES).map((a, i) => (
                    <ActorFace key={a!.user_id ?? a!.login ?? i} actor={a} size={14} />
                  ))}
                </span>
                {actors.length === 1 && (actors[0]!.name || actors[0]!.login) ? (
                  <span className="ml-1 text-sol-text-muted">{actors[0]!.name || actors[0]!.login}</span>
                ) : actors.length > MAX_FACES ? (
                  <span className="ml-1 text-sol-text-dim">+{actors.length - MAX_FACES}</span>
                ) : null}
              </span>
            ) : null}
            {transcript ? (
              <>
                {first.map((p) => <React.Fragment key={p.kind}>{phrase(p)}</React.Fragment>)}
                {/* On a narrow pane the extras give way first, then the title. */}
                <span className="truncate min-w-0 shrink-[9999]">
                  {group.phrases.filter((p) => !first.includes(p)).map((p) => (
                    <React.Fragment key={p.kind}>
                      <span className="text-sol-text-dim/50 mr-1.5">·</span>
                      <span className="text-sol-text mr-1.5" style={p.accent ? { color: accentVar(p.accent) } : undefined}>{p.text}</span>
                    </React.Fragment>
                  ))}
                  {prLabel ? <span className="font-mono text-sol-text-dim/80 mr-1.5">{prLabel}</span> : null}
                  {branch ? <span className="font-mono text-sol-text-dim/80" title={branches.join("\n")}>{branch}</span> : null}
                </span>
              </>
            ) : (
              <>
                {group.phrases.map((p, i) => (
                  <React.Fragment key={p.kind}>
                    {i > 0 ? <span className="text-sol-text-dim/50">·</span> : null}
                    {phrase(p)}
                  </React.Fragment>
                ))}
                {branch ? (
                  <span className="font-mono text-meta text-sol-text-dim/80 flex-shrink-0 truncate max-w-[16rem]" title={branches.join("\n")}>{branch}</span>
                ) : null}
              </>
            )}
            <span className="inline-flex items-center self-center gap-0.5 text-meta text-sol-text-dim tabular-nums flex-shrink-0" title={`${events.length} events`}>
              <ChevronRight className={`w-3 h-3 transition-transform ${open ? "rotate-90" : ""}`} />
              {transcript ? events.length : `${events.length} events`}
            </span>
            <span
              className="ml-auto text-meta text-sol-text-dim tabular-nums flex-shrink-0 pl-1"
              title={`${formatDateFull(oldest.at)} to ${formatDateFull(newest.at)}`}
            >
              {relTimeShort(newest.at, now)}
            </span>
          </div>

          {transcript ? null : (
            <EventRefPills
              refs={{ pr: pr ?? undefined, commit: commits.length === 1 ? commits[0] : undefined }}
              sessionIds={sessions.slice(0, 3)}
              onNavigate={onNavigate}
            />
          )}
        </div>
      </div>

      {open ? (
        <div className="ml-[25px] mt-0.5 pl-2 border-l border-sol-border/20 space-y-0.5">
          {(transcript ? [...events].reverse() : events).map((event) => (
            <React.Fragment key={event.id}>
              {renderMember?.(event.id) ?? (
                <ExternalEventRow
                  event={event}
                  density={density}
                  onNavigate={onNavigate}
                  omitRefs={transcript || sessions.length === 1 ? ["session_id"] : undefined}
                />
              )}
            </React.Fragment>
          ))}
        </div>
      ) : null}
    </div>
  );
}

function uniqueBy<T>(items: T[], key: (item: T) => string): T[] {
  const seen = new Set<string>();
  const out: T[] = [];
  for (const item of items) {
    const k = key(item);
    if (seen.has(k)) continue;
    seen.add(k);
    out.push(item);
  }
  return out;
}

export default ExternalEventGroupRow;
