// /prompts: one day of what each person typed into sessions, a column each.
// The day lives in the query string (`d=`, the viewer's local YYYY-MM-DD), so
// a link lands on the same day; so do the filters, sorts and Show chips
// (promptFilters), which a bare address fills from the viewer's last choice.
// Prompts in a row to one session share a header naming the session and the
// facts the Show chips pick (its priority, task, PR, project, branch).
import { Check, ChevronLeft, ChevronRight, Folder, GitBranch } from "lucide-react";
import Link from "next/link";
import { useRouter, useSearchParams } from "next/navigation";
import { memo, useCallback, useMemo, useRef, useState } from "react";
import { addDays } from "@codecast/convex/convex/lib/teamDay";
import { stripPastedContent } from "@codecast/shared/contracts";
import { localDay, parseDay } from "../../lib/changesDay";
import { activeTeamIdOf } from "../../lib/activeTeam";
import { rememberFilters, useRememberedFilters } from "../../lib/rememberedFilters";
import { useInboxStore } from "../../store/inboxStore";
import { useTeamRosterIdentity, useViewerIdentity, type RosterIdentity } from "../../hooks/useTeamRoster";
import { usePromptDay, useSyncPromptDay, type PromptRow } from "../../hooks/useSyncPrompts";
import { useCoarseNow } from "../../hooks/useCoarseNow";
import { useOverflows } from "../../hooks/useOverflows";
import { MessageMarkdown } from "../conversation/markdown";
import { EntityIdPill } from "../EntityIdPill";
import { Avatar } from "../tasks/TaskCommentStream";
import { PageHeader } from "../ui/page-header";
import { badgeVariants } from "../ui/badge";
import { PromptsToolbar } from "./PromptsToolbar";
import {
  FILTER_KEYS, columnsOf, dayFacets, facetCounts, filterParams, filterRows, isNarrowed, readFilters, runsOf,
  type PromptColumn, type PromptFilters, type PromptRun, type ShowKind,
} from "./promptFilters";

const PROMPT_MAX_HEIGHT = 220;

type Column = PromptColumn<RosterIdentity>;
const nameOf = (p: RosterIdentity | undefined) => p?.name || p?.github_username || "Someone";
const timeOf = (ts: number) => new Date(ts).toLocaleTimeString([], { hour: "numeric", minute: "2-digit" });

export function PromptsPage() {
  const params = useSearchParams();
  const router = useRouter();
  const now = useCoarseNow(60_000);
  const today = localDay(0, now);
  const asked = params.get("d");
  const date = asked && parseDay(asked) && asked <= today ? asked : today;

  const opened = useRememberedFilters("prompts", FILTER_KEYS, params);
  const filters = useMemo(() => readFilters(opened), [opened]);
  const hrefFor = useCallback((f: PromptFilters, d: string) => {
    const q = new URLSearchParams(params.toString());
    for (const [k, v] of Object.entries(filterParams(f))) {
      if (v === null) q.delete(k);
      else q.set(k, v);
    }
    if (d === today) q.delete("d");
    else q.set("d", d);
    const s = q.toString();
    return s ? `/prompts?${s}` : "/prompts";
  }, [params, today]);
  const go = (d: string) => router.replace(hrefFor(filters, d));
  const setFilters = useCallback((f: PromptFilters) => {
    rememberFilters("prompts", filterParams(f));
    router.replace(hrefFor(f, date));
  }, [router, hrefFor, date]);
  const [search, setSearch] = useState("");

  const teamId = useInboxStore((s) => activeTeamIdOf(s));
  const feed = useSyncPromptDay(teamId, date);
  const rows = usePromptDay(teamId, date);
  const roster = useTeamRosterIdentity();
  const viewer = useViewerIdentity();
  const personOf = useMemo(() => {
    const all = viewer ? [viewer, ...roster] : roster;
    return (id: string) => all.find((m) => m._id === id);
  }, [roster, viewer]);
  const shown = useMemo(() => filterRows(rows, filters, search), [rows, filters, search]);
  const columns = useMemo(() => columnsOf(shown, personOf, nameOf, viewer?._id, filters), [shown, personOf, viewer?._id, filters]);
  const facets = useMemo(() => dayFacets(rows), [rows]);
  const counts = useMemo(() => facetCounts(rows, filters, search), [rows, filters, search]);
  // The day's typers and anyone the filter names, so a remembered pick who typed nothing today keeps their name and can be unpicked.
  const people = useMemo(
    () => [...new Set([...facets.people, ...filters.people])]
      .sort((a, b) => Number(b === viewer?._id) - Number(a === viewer?._id) || nameOf(personOf(a)).localeCompare(nameOf(personOf(b))))
      .map((id) => { const p = personOf(id); return { userId: id, name: nameOf(p), image: p?.image || p?.github_avatar_url }; }),
    [facets.people, filters.people, personOf, viewer?._id],
  );
  // A day with nothing typed reads "0 prompts", whatever filter carried over.
  const narrowed = rows.length > 0 && isNarrowed(filters, search);

  // The day's controls and tally, drawn by whichever header is up.
  const peopleCount = `${columns.length} ${columns.length === 1 ? "person" : "people"}`;
  const tally = narrowed
    ? `${shown.length} of ${rows.length} prompts · ${peopleCount}`
    : `${rows.length} ${rows.length === 1 ? "prompt" : "prompts"} · ${peopleCount}`;
  const dayNav = (
        <div className="flex items-center gap-1">
          <button type="button" aria-label="Previous day" onClick={() => go(addDays(date, -1))} className="rounded p-1 text-sol-text-muted hover:bg-sol-bg-alt hover:text-sol-text">
            <ChevronLeft className="h-4 w-4" />
          </button>
          <input
            type="date"
            value={date}
            max={today}
            onChange={(e) => e.target.value && go(e.target.value)}
            className="rounded border border-sol-border/40 bg-transparent px-2 py-0.5 font-mono text-[12px] text-sol-text"
            aria-label="Day"
          />
          <button type="button" aria-label="Next day" disabled={date >= today} onClick={() => go(addDays(date, 1))} className="rounded p-1 text-sol-text-muted hover:bg-sol-bg-alt hover:text-sol-text disabled:opacity-30 disabled:hover:bg-transparent">
            <ChevronRight className="h-4 w-4" />
          </button>
          {date !== today && (
            <button type="button" onClick={() => go(today)} className="ml-1 rounded px-2 py-0.5 text-[12px] text-sol-blue hover:bg-sol-blue/10">
              Today
            </button>
          )}
        </div>
  );

  return (
    <div className="flex h-full min-h-0 flex-col">
      <PageHeader
        legacy={
          <header className="flex shrink-0 items-center gap-3 border-b border-sol-border/40 px-5 py-3">
            <h1 className="text-[15px] font-semibold text-sol-text">Prompts</h1>
            {dayNav}
            <span className="ml-auto font-mono text-[12px] tabular-nums text-sol-text-muted">
              {tally}
            </span>
          </header>
        }
        title="Prompts"
        count={tally}
        tabs={dayNav}
      />
      {teamId && rows.length > 0 && (
        <PromptsToolbar filters={filters} onChange={setFilters} onSearch={setSearch} people={people} projects={facets.projects} counts={counts} />
      )}
      {!teamId ? (
        <Empty>Prompts shows a team's day. Switch to a team to see it.</Empty>
      ) : rows.length === 0 ? (
        <Empty>{feed.ready || feed.refused ? "Nobody typed a prompt this day." : "Loading…"}</Empty>
      ) : columns.length === 0 ? (
        <Empty>No prompts match.</Empty>
      ) : (
        <div className="flex min-h-0 flex-1 gap-3 overflow-x-auto p-3">
          {columns.map((c) => <PersonColumn key={c.userId} column={c} show={filters.show} />)}
        </div>
      )}
    </div>
  );
}

function Empty({ children }: { children: React.ReactNode }) {
  return <div className="flex flex-1 items-center justify-center text-sm text-sol-text-muted">{children}</div>;
}

function PersonColumn({ column, show }: { column: Column; show: readonly ShowKind[] }) {
  const name = nameOf(column.person);
  const image = column.person?.image || column.person?.github_avatar_url;
  const runs = useMemo(() => runsOf(column.rows), [column.rows]);
  return (
    <section data-prompts-column={column.userId} className="flex w-[380px] min-w-[300px] shrink-0 flex-col rounded-lg border border-sol-border/40 bg-sol-bg-alt/40">
      <div className="flex shrink-0 items-center gap-2 border-b border-sol-border/30 px-3 py-2">
        <Avatar name={name} image={image} size="md" />
        <span className="truncate text-[13px] font-medium text-sol-text">{name}</span>
        <span className="ml-auto font-mono text-meta tabular-nums text-sol-text-muted">
          {column.rows.length} · {column.words.toLocaleString()}w
        </span>
      </div>
      <div className="min-h-0 flex-1 space-y-3 overflow-y-auto p-2">
        {runs.map((run) => <RunBlock key={run.key} run={run} show={show} />)}
      </div>
    </section>
  );
}

const CHIP = `${badgeVariants({ variant: "neutral" })} min-w-0 max-w-[12rem] gap-1 overflow-hidden`;

/** Prompts in a row to one session: a header naming the session and the facts the Show chips pick, then each prompt. */
const RunBlock = memo(function RunBlock({ run, show }: { run: PromptRun; show: readonly ShowKind[] }) {
  const first = run.rows[0];
  const on = (k: ShowKind) => show.includes(k);
  const chips = [
    on("priority") && first.priority && <EntityIdPill key="priority" shortId={first.priority} compact />,
    on("task") && first.task && <EntityIdPill key="task" shortId={first.task} compact />,
    on("pr") && first.pr && <EntityIdPill key="pr" shortId={first.pr} certain compact />,
    on("project") && first.project && <span key="project" data-prompt-chip="project" className={CHIP}><Folder className="size-3 shrink-0" aria-hidden /><span className="truncate">{first.project}</span></span>,
    on("branch") && first.branch && <span key="branch" data-prompt-chip="branch" className={CHIP} title={first.branch}><GitBranch className="size-3 shrink-0" aria-hidden /><span className="truncate">{first.branch}</span></span>,
  ].filter(Boolean);
  const head = on("session") || chips.length > 0;
  return (
    <div data-prompt-run={run.conversation_id}>
      {head && (
        // Wraps: the session's title first, its chips after it while they fit, else on the line below.
        <div data-prompt-run-head className="flex min-w-0 flex-wrap items-center gap-x-1.5 gap-y-1 px-1 pb-1 text-meta">
          {on("session") && (
            <Link href={`/conversation/${first.conversation_id}#msg-${first.message_id}`} className="min-w-0 max-w-full truncate font-medium text-sol-text-muted hover:text-sol-blue">
              {first.session_title}
            </Link>
          )}
          {chips.map((chip, i) => <span key={i} className="inline-flex min-w-0 max-w-[14rem] shrink-0 overflow-hidden">{chip}</span>)}
        </div>
      )}
      <div className="space-y-1.5">
        {run.rows.map((r) => <PromptCard key={r._id} row={r} />)}
      </div>
    </div>
  );
});

const PromptCard = memo(function PromptCard({ row }: { row: PromptRow }) {
  const ref = useRef<HTMLDivElement>(null);
  const [open, setOpen] = useState(false);
  const text = useMemo(() => stripPastedContent(row.text).trim(), [row.text]);
  const overflows = useOverflows(ref, PROMPT_MAX_HEIGHT, [text]);
  const href = `/conversation/${row.conversation_id}#msg-${row.message_id}`;
  const header = (
    <Link href={href} title="Open in the session" className="font-mono text-meta tabular-nums text-sol-text-dim hover:text-sol-blue">
      {timeOf(row.timestamp)}
    </Link>
  );
  if (row.decision) return <DecisionCard row={row} decision={row.decision} header={header} text={text} />;
  return (
    <article className="rounded-md border border-sol-border/30 bg-sol-card px-3 py-2">
      {header}
      <div
        ref={ref}
        className="prose prose-invert prose-sm mt-1 max-w-none break-words text-sm text-sol-text"
        style={!open && overflows ? { maxHeight: PROMPT_MAX_HEIGHT, overflow: "hidden" } : undefined}
      >
        <MessageMarkdown content={text} userText />
      </div>
      {(overflows || row.clipped) && (
        <div className="mt-1 flex gap-3 text-meta">
          {overflows && (
            <button type="button" onClick={() => setOpen((o) => !o)} className="text-sol-text-dim hover:text-sol-blue">
              {open ? "Show less" : "Show all"}
            </button>
          )}
          {row.clipped && open && (
            <Link href={href} className="text-sol-text-dim hover:text-sol-blue">Rest in the session</Link>
          )}
        </div>
      )}
    </article>
  );
});

// A decision answer: the question it answered, then the answer. A picked
// option reads as a choice (a check and its label); a written answer reads
// like any prompt.
function DecisionCard({ row, decision, header, text }: { row: PromptRow; decision: NonNullable<PromptRow["decision"]>; header: React.ReactNode; text: string }) {
  const [open, setOpen] = useState(false);
  return (
    <article className="rounded-md border border-sol-border/30 border-l-2 border-l-sol-violet/60 bg-sol-card px-3 py-2">
      {header}
      <button
        type="button"
        onClick={() => setOpen((o) => !o)}
        aria-expanded={open}
        className="mt-1 flex w-full items-start gap-1.5 text-left text-[12px] text-sol-text-muted hover:text-sol-text"
      >
        <span className="shrink-0 text-mark uppercase leading-[18px] tracking-wide text-sol-violet">decision</span>
        <span className={`leading-[18px] ${open ? "" : "line-clamp-2"}`}>{decision.question || "the agent's question"}</span>
      </button>
      {decision.picked ? (
        <div className="mt-1 flex items-start gap-1.5 text-sm font-medium text-sol-text">
          <Check className="mt-0.5 h-3.5 w-3.5 shrink-0 text-sol-green" />
          <span className="min-w-0 break-words">{text}</span>
        </div>
      ) : (
        <div className="prose prose-invert prose-sm mt-1 max-w-none break-words text-sm text-sol-text">
          <MessageMarkdown content={text} userText />
        </div>
      )}
      {row.clipped && <Link href={`/conversation/${row.conversation_id}#msg-${row.message_id}`} className="mt-1 block text-meta text-sol-text-dim hover:text-sol-blue">Rest in the session</Link>}
    </article>
  );
}
