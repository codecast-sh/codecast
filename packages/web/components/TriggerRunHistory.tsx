"use client";

// Past runs of one schedule, as a clickable list — every entry lands the user
// on the MESSAGE that triggered that run (the `<scheduled-task>` turn for
// inject schedules, the opening prompt for spawned runs). One component +
// one data hook shared by every surface that shows a schedule (the /schedules
// page rows, the conversation strip, the inbox schedule dock) so the payload
// shape and the "click a run → land on its trigger" behavior can't drift.
//
// Navigation is store-driven everywhere (requestNavigate): the conversation
// switch and the scroll-to-trigger target are paired atomically, and the inbox
// shell resolves cached, dismissed/folded, and unsynced runs alike — the same
// path bookmarks and search hits ride. A plain /conversation/#msg- href is
// NOT used here: that full-page redirect re-enters the tab shell, whose ?s=
// re-assert can eat the scroll target (verified racing during this build).

import { Fragment, useState } from "react";
import { useRouter } from "next/navigation";
import { useTriggerRuns as useStoreTriggerRuns, useTriggerRunHistory } from "../hooks/useSyncTriggers";
import { ArrowUpRight } from "lucide-react";
import { fmtClock, fmtDuration } from "./triggerCadence";
import { ShortcutTooltip } from "./KeyboardShortcutsHelp";
import { useInboxStore } from "../store/inboxStore";


// agentTasks.webListRuns payload. `_id` is the conversation a run lives in
// (inject runs share their schedule's home conversation); `run_key` is unique
// per run; `trigger_message_id` is the message that fired it.
// A "skipped_precheck" entry is a firing the --precheck gate refused: no agent
// ran, so it has no conversation and nothing to open. `title` is the reason.
export type TriggerRun = {
  _id: string;
  run_key: string;
  kind: "spawn" | "inject" | "skipped_precheck";
  short_id?: string;
  title: string;
  created_at: number;
  status?: string;
  idle_summary?: string;
  trigger_message_id?: string;
  trigger_message_timestamp?: number;
  precheck_command?: string;
  precheck_output?: string;
  source?: string;
};

// A schedule's run history, from the store (hooks/useSyncTriggers feeds and
// reads store.agentTaskRuns). Pass null/undefined to skip (e.g. while the
// surface is collapsed) so closed rows cost no query.
export function useTriggerRuns(taskId: string | null | undefined): TriggerRun[] | undefined {
  return useStoreTriggerRuns(taskId) as TriggerRun[] | undefined;
}

// A firing listed within this long of the trigger's last_run_at is that
// firing: a spawned run's conversation is created a moment after it fires.
const LISTED_SLACK_MS = 15 * 60_000;

// A schedule's run history with how it stands against the trigger's own
// record of its last firing. `behind` is set when that firing is not the
// newest listed run: "refreshing" while the live list has not answered (the
// cache painted first), "unlisted" once it has and still lacks it.
export function useTriggerRunHistoryState(
  taskId: string | null | undefined,
  lastRunAt: number | undefined,
): { runs: TriggerRun[] | undefined; behind: null | "refreshing" | "unlisted" } {
  const { runs, live } = useTriggerRunHistory(taskId);
  const newest = runs?.[0]?.created_at;
  const isBehind = !!runs && runs.length > 0 && !!lastRunAt && newest !== undefined && newest < lastRunAt - LISTED_SLACK_MS;
  return { runs: runs as TriggerRun[] | undefined, behind: isBehind ? (live ? "unlisted" : "refreshing") : null };
}

// Navigate to a run's trigger message through the store's atomic deep-link
// channel. Shared by the run list below and the strip's run chips. A skipped
// run has no conversation, so this is a no-op for one — the surfaces below
// render those as plain rows rather than buttons.
export function openRunInStore(run: TriggerRun) {
  if (run.kind === "skipped_precheck") return;
  useInboxStore.getState().requestNavigate(
    run._id,
    run.trigger_message_id
      ? {
          scrollToMessageId: run.trigger_message_id,
          scrollToMessageTimestamp: run.trigger_message_timestamp,
        }
      : undefined,
  );
}

const PAGE = 8;

// Compact age for rail labels: the leading unit only ("22h", not "22h 3m").
export function shortAgo(ms: number): string {
  return fmtDuration(Math.max(0, ms)).split(" ")[0];
}

// Resting run-dot fill: mixed toward the card surface (not an alpha tint) so
// the timeline's connector line doesn't show through the dot it passes under.
const DOT_RESTING = "bg-[color-mix(in_srgb,var(--sol-orange)_55%,var(--sol-card))]";

// A firing the precheck refused. Same timeline geometry as a real run — dot,
// number, age — but hollow and unclickable, because there is no session to
// open. Two lines of information the user actually needs: what the gate said,
// and what the gate was.
function SkippedRunRow({ run, num, now }: { run: TriggerRun; num: number; now: number }) {
  return (
    <ShortcutTooltip
      label={run.precheck_command ? `${run.source ? `${run.source} precheck` : "precheck"}: ${run.precheck_command}` : "skipped by the precheck"}
      hint={run.precheck_output || undefined}
    >
      <div
        data-testid="trigger-run-skipped"
        className="relative flex items-center gap-2 w-full min-w-0 rounded-md py-1 pr-1.5 text-left text-meta opacity-80"
      >
        <span className="w-4 h-4 shrink-0 flex items-center justify-center">
          <span className="w-[7px] h-[7px] rounded-full border border-sol-text-dim/70 bg-sol-bg" />
        </span>
        <span className="shrink-0 w-[34px] font-mono text-meta tabular-nums text-sol-text-dim">
          #{num}
        </span>
        <ShortcutTooltip label={new Date(run.created_at).toLocaleString()}>
          <span className="shrink-0 w-[5.75rem] text-meta text-sol-text-dim tabular-nums">
            {fmtDuration(Math.max(0, now - run.created_at))} ago
          </span>
        </ShortcutTooltip>
        <span className="shrink-0 px-1 rounded border border-sol-border bg-sol-bg-alt/60 text-meta text-sol-text-dim">
          skipped
        </span>
        <span className="truncate min-w-0 text-sol-text-dim">{run.title}</span>
      </div>
    </ShortcutTooltip>
  );
}

export function TriggerRunList({
  runs,
  now,
  currentConversationId,
  onOpened,
  ensureInboxRoute,
  onOpenRun,
  className,
}: {
  runs: TriggerRun[];
  now: number;
  // Marks runs living in the conversation the user is already viewing — they
  // still click (scroll to the trigger), the chip just says where they are.
  currentConversationId?: string | null;
  // Called after navigation, so overlays (the dock roster) close.
  onOpened?: () => void;
  // Set on surfaces OUTSIDE the inbox route (the /schedules page): nothing
  // there consumes requestNavigate, so after priming the store we route to
  // the inbox — its watchers pick up the parked target + scroll pair intact.
  ensureInboxRoute?: boolean;
  // Replaces opening a run through the store (the marketing hero's fixture runs).
  onOpenRun?: (run: TriggerRun) => void;
  className?: string;
}) {
  const router = useRouter();
  const [limit, setLimit] = useState(PAGE);
  if (runs.length === 0) return null;
  const visible = runs.slice(0, limit);

  return (
    <div className={className}>
      {/* Vertical timeline: a spine joins the run dots into one history,
          fading toward the older end so the eye lands on the newest run. */}
      <div className="relative flex flex-col">
        <span
          aria-hidden
          className="absolute left-2 top-3 bottom-3 w-px -translate-x-1/2 bg-gradient-to-b from-sol-orange/50 via-sol-orange/15 to-transparent"
        />
        {visible.map((run, i) => {
          const num = runs.length - i;
          const latest = i === 0;
          if (run.kind === "skipped_precheck") {
            return (
              <SkippedRunRow key={run.run_key} run={run} num={num} now={now} />
            );
          }
          // Inject runs all live in the home conversation — flagging each of
          // them "this session" would stamp every row. Only a spawned run is
          // distinctly the session being viewed.
          const here = run.kind === "spawn" && run._id === currentConversationId;
          // Inject runs all live in one conversation, so its title would just
          // repeat down the list — the fire time is the informative label.
          // Spawned runs are distinct sessions worth naming.
          const label = run.kind === "inject" ? fmtClock(run.created_at) : run.idle_summary || run.title;
          const tip = run.trigger_message_id
            ? "Open the message that triggered this run"
            : "Open this run's session";
          return (
            <ShortcutTooltip key={run.run_key} label={tip}>
              <button
                onClick={(e) => {
                  e.stopPropagation();
                  if (onOpenRun) return onOpenRun(run);
                  openRunInStore(run);
                  if (ensureInboxRoute) router.push(`/inbox?s=${run._id}`);
                  onOpened?.();
                }}
                className="group/run relative flex items-center gap-2 w-full min-w-0 rounded-md py-1 pr-1.5 text-left text-meta hover:bg-sol-cyan/10 transition-colors"
              >
                {/* Fixed-height dot slot keeps every center on the spine even
                    though the latest dot is a size up. */}
                <span className="w-4 h-4 shrink-0 flex items-center justify-center">
                  <span
                    className={`rounded-full transition-[transform,background-color] duration-100 group-hover/run:scale-125 ${
                      latest
                        ? "w-2 h-2 bg-sol-orange shadow-[0_0_0_3px] shadow-sol-orange/15"
                        : `w-[7px] h-[7px] ${DOT_RESTING} group-hover/run:bg-sol-orange`
                    }`}
                  />
                </span>
                <span
                  className={`shrink-0 w-[34px] font-mono text-meta tabular-nums ${
                    latest ? "text-sol-text-muted" : "text-sol-text-dim"
                  }`}
                >
                  #{num}
                </span>
                <ShortcutTooltip label={new Date(run.created_at).toLocaleString()}>
                  <span className="shrink-0 w-[5.75rem] text-meta text-sol-text-dim tabular-nums">
                    {fmtDuration(Math.max(0, now - run.created_at))} ago
                  </span>
                </ShortcutTooltip>
                <span
                  className={`truncate min-w-0 transition-colors group-hover/run:text-sol-text ${
                    latest ? "text-sol-text" : "text-sol-text-muted"
                  }`}
                >
                  {label}
                </span>
                {here && (
                  <span className="shrink-0 px-1 rounded border border-sol-orange/40 bg-sol-orange/10 text-meta text-sol-orange">
                    this session
                  </span>
                )}
                <ArrowUpRight className="w-3 h-3 shrink-0 ml-auto text-sol-cyan opacity-0 group-hover/run:opacity-100 transition-opacity" />
              </button>
            </ShortcutTooltip>
          );
        })}
      </div>
      {runs.length > limit && (
        <button
          onClick={(e) => {
            e.stopPropagation();
            setLimit((l) => l + PAGE);
          }}
          className="text-meta text-sol-cyan hover:underline underline-offset-2 mt-0.5 pl-6"
        >
          show {Math.min(PAGE, runs.length - limit)} more · {runs.length - limit} older
        </button>
      )}
    </div>
  );
}

// Horizontal run rail for the conversation header strip: the same history as
// connected dots reading future → past, left to right — a hollow pulsing node
// for the next fire (when armed), a "now" tick, then every past run newest
// first. One text line tall — the header can't afford stacked label rows, so
// each node is dot + age side by side and the run number and exact fire time
// live in the tooltip. Each run node rides the same openRunInStore deep-link
// as the list.
export function TriggerRunRail({
  runs,
  now,
  conversationId,
  nextRunAt,
  className,
}: {
  runs: TriggerRun[];
  now: number;
  // The conversation being viewed — its own spawned run gets the ringed dot.
  conversationId: string;
  // Set only while the trigger is armed; renders the hollow "next" node.
  nextRunAt?: number;
  className?: string;
}) {
  // One text line tall: a skipped firing has no session to open and no age
  // worth a node here, so the rail shows sessions only. The full history,
  // skips included, is on the trigger's own page.
  const sessions = runs.filter((r) => r.kind !== "skipped_precheck");
  if (sessions.length === 0) return null;
  const msToNext = nextRunAt !== undefined ? nextRunAt - now : undefined;
  return (
    <div className={`flex items-center gap-2 min-w-0 ${className ?? ""}`}>
      <span className="shrink-0 text-mark font-semibold uppercase tracking-wider text-sol-text-dim">
        {sessions.length} run{sessions.length === 1 ? "" : "s"}
      </span>
      <div className="flex items-center min-w-0 overflow-x-auto">
        {msToNext !== undefined && (
          <>
            <ShortcutTooltip label={`Next fire at ${fmtClock(nextRunAt!)}`}>
              <span className="flex items-center gap-[3px] px-1 shrink-0 cursor-default">
                <span className="w-2 h-2 rounded-full border-[1.5px] border-sol-orange bg-sol-bg animate-pulse motion-reduce:animate-none" />
                <span className="text-meta leading-none text-sol-orange tabular-nums whitespace-nowrap">
                  {msToNext > 0 ? shortAgo(msToNext) : "due"}
                </span>
              </span>
            </ShortcutTooltip>
            {/* "Now" tick: future to its left, history to its right. */}
            <span aria-hidden className="shrink-0 w-px h-3 mx-0.5 bg-sol-cyan/50" />
          </>
        )}
        {sessions.map((r, i) => {
          // Inject runs all share the home conversation, so only a spawned
          // run can claim "this is the session you're looking at".
          const here = r.kind === "spawn" && r._id === conversationId;
          const num = sessions.length - i;
          const tooltip =
            r.kind === "inject"
              ? `#${num} · fired ${fmtClock(r.created_at)}`
              : r.idle_summary
                ? `#${num} · ${r.title} — ${r.idle_summary}`
                : `#${num} · ${r.title}`;
          const hint = here
            ? "this session — jump to the trigger"
            : r.trigger_message_id
              ? "open the trigger message"
              : undefined;
          return (
            <Fragment key={r.run_key}>
              {/* Connector stub between nodes — keeps the dots reading as one
                  timeline without a line striking through the age labels. */}
              {i > 0 && <span aria-hidden className="shrink-0 w-2 h-px bg-sol-orange/25" />}
              <ShortcutTooltip label={tooltip} hint={hint}>
                <button
                  onClick={() => openRunInStore(r)}
                  className="group/node flex items-center gap-[3px] px-1 py-0.5 rounded shrink-0 hover:bg-sol-orange/10 transition-colors"
                >
                  <span
                    className={`rounded-full transition-[transform,background-color] duration-100 group-hover/node:scale-125 ${
                      here
                        ? "w-2 h-2 bg-sol-orange shadow-[0_0_0_2px] shadow-sol-orange/20"
                        : i === 0
                          ? "w-2 h-2 bg-sol-orange"
                          : `w-[7px] h-[7px] ${DOT_RESTING} group-hover/node:bg-sol-orange`
                    }`}
                  />
                  <span
                    className={`text-meta leading-none tabular-nums whitespace-nowrap ${
                      here ? "font-semibold text-sol-orange" : "text-sol-text-dim"
                    }`}
                  >
                    {shortAgo(now - r.created_at)}
                  </span>
                </button>
              </ShortcutTooltip>
            </Fragment>
          );
        })}
      </div>
    </div>
  );
}
