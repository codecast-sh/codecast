"use client";

// The /priorities call banner: the viewer's newest call in the last twelve
// hours whose summary feeds their priorities (priorities.callLine). Its head
// is the call (its title opens it), when it ended, and a close. Under it,
// while the call is on its way, "Reading it for your priorities"; then what
// the call listener did with it as one flat list, a line per priority it
// changed (the ones it noted, then the ones it started, marked New), each
// opening that priority's page at the call's entry in its History
// (`?call=cl-286`); or "Nothing in it for your priorities". For someone the
// listener is not on for, their pass's output is not per call, so the banner
// is gone once it stops listening. Closing it keeps that call gone on every
// device (clientState.dismissed.priority_call_line holds its end time), and
// the next call shows; it also leaves by itself when the window ends. It sits
// on the list's own columns: its marks on the rank column, its titles where
// the list's titles start. When the page's filters narrow the list, it lists
// only the changed priorities they keep, and is gone when they keep none.

import Link from "next/link";
import { ChevronRight, Loader2, MessagesSquare, Phone, Target, X } from "lucide-react";
import { AgentTypeIcon } from "../AgentTypeIcon";
import { SessionChip } from "../tasks/TaskSessionAction";
import { Button } from "../ui/button";
import { api as _api } from "@codecast/convex/convex/_generated/api";
import { callPathRef } from "@codecast/shared/contracts";
import { CALL_LINE_WINDOW_MS, type PriorityCallLine } from "@codecast/shared/contracts/priorities";
import { useQueryNoThrow } from "../../hooks/useQueryNoThrow";
import { useNowWhen } from "../../hooks/useCoarseNow";
import { usePriorityDetail, useSyncPriorityDetail } from "../../hooks/usePriorityDetail";
import { useT } from "../../hooks/useI18n";
import { callTitle } from "../../lib/calls/roomLabels";
import { priorityHref, RANK_FILL } from "../../lib/priorities";
import { ago } from "../../lib/priorityList";
import { cn } from "../../lib/utils";
import { useInboxStore } from "../../store/inboxStore";

const api = _api as any;

/** What the banner says at `now`: listening, what the listener did, or nothing. */
function callLineState(line: PriorityCallLine | null | undefined, now: number): "listening" | "heard" | null {
  if (!line || now - line.ended_at > CALL_LINE_WINDOW_MS) return null;
  if (line.until !== null && line.until > now) return "listening";
  return line.heard ? "heard" : null;
}

/** A priority's page at a call's entry in its History. */
const atCall = (shortId: string, call: string) => `${priorityHref(shortId)}?call=${encodeURIComponent(call)}`;

/** `keeps`: whether the page's filters keep a priority (by short id); absent while nothing narrows the list. */
export function CallLiveLine({ keeps }: { keeps?: (shortId: string) => boolean } = {}) {
  const qp = typeof window !== "undefined" ? new URLSearchParams(window.location.search) : new URLSearchParams();
  if (qp.get("discuss") === "all") {
    const combos: Array<[string, string, string, string | null]> = [
      ["A · filled, heard", "a", "many", null],
      ["B · outline, heard", "b", "many", null],
      ["C · row (rejected)", "c", "many", null],
      ["B · after the press", "b", "many", "jx754b1"],
      ["B · nothing in it", "b", "nothing", null],
      ["B · still listening", "b", "listening", null],
    ];
    return <div>{combos.map(([label, v, c, pr]) => <div key={label} data-mock={label}><p className="text-meta text-sol-text-dim">{label}</p><CallLiveLineInner keeps={keeps} mockV={v} mockCls={c} mockPressed={pr} /></div>)}</div>;
  }
  return <CallLiveLineInner keeps={keeps} mockV={null} mockCls={null} mockPressed={null} />;
}

function CallLiveLineInner({ keeps, mockV, mockCls, mockPressed }: { keeps?: (shortId: string) => boolean; mockV: string | null; mockCls: string | null; mockPressed: string | null }) {
  const t = useT();
  const line = useQueryNoThrow(api.priorities.callLine, {}, { remember: true }).data as PriorityCallLine | null | undefined;
  // Re-reads when what it says changes on the clock alone: a wait runs out, the window ends, the age moves on.
  const now = useNowWhen((at) => `${callLineState(line, at)}|${line ? ago(line.ended_at, at) : ""}`, 30_000);
  const title = useInboxStore((s) => (line ? callTitle(line.call as any, s as any) : ""));
  const closedUpTo = useInboxStore((s) => s.clientState.dismissed?.priority_call_line ?? 0);
  const close = useInboxStore((s) => s.updateClientDismissed);
  let state = callLineState(line, now);
  if (mockV && line) state = mockCls === "listening" ? "listening" : "heard";
  if (!line || !state || (!mockV && line.ended_at <= closedUpTo)) return null;
  const call = callPathRef(line.call);
  const heard = mockCls === "nothing" ? { noted: [], started: [] } : mockCls === "many" ? { noted: ["pri-338", "pri-346"], started: ["pri-368"] } : (line.heard ?? { noted: [], started: [] });
  const changed = [...heard.noted.map((id) => ({ id, started: false })), ...heard.started.map((id) => ({ id, started: true }))]
    .filter((c) => mockCls === "many" || !keeps || keeps(c.id));
  if (keeps && state === "heard" && changed.length === 0) return null;
  const age = ago(line.ended_at, now);
  return (
    <section data-call-live-line={state} aria-label={t("Call")} className="-mx-2 mb-3 mt-1 rounded-lg border border-sol-border/70 bg-sol-bg-alt/60">
      <div className="flex min-w-0 items-center gap-2 py-1 pl-[7px] pr-1">
        <span className="flex w-5 shrink-0 justify-center"><Phone aria-hidden className="size-3.5 text-sol-cyan" /></span>
        {/* The title keeps the line; when the pane is narrow, when it ended wraps under it. */}
        <span className="flex min-w-0 flex-1 flex-wrap items-baseline gap-x-2">
          <Link href={`/calls/${call}`} data-call-title className="min-w-0 max-w-full truncate text-ui font-medium text-sol-text hover:underline">
            {title}
          </Link>
          <span className="whitespace-nowrap text-meta text-sol-text-dim">
            {age === "just now" ? t("ended just now") : t("ended {age} ago", { age })}
            {changed.length > 0 && <> · {t("{count, plural, one {changed # priority} other {changed # priorities}}", { count: changed.length })}</>}
          </span>
        </span>
        {mockV === "a" && (state === "heard" || mockCls === "listening") && (mockPressed ? <SessionChip id={mockPressed} /> : (
          <Button size="xs" className="shrink-0" title={t("Talk this call through against your priorities")}><MessagesSquare aria-hidden />{t("Discuss")}</Button>))}
        {mockV === "b" && (state === "heard" || mockCls === "listening") && (mockPressed ? <SessionChip id={mockPressed} /> : (
          <Button variant="outline" size="xs" className="shrink-0" title={t("Talk this call through against your priorities")}><MessagesSquare aria-hidden />{t("Discuss")}</Button>))}
        <button
          type="button"
          data-call-live-close
          aria-label={t("Close")}
          title={t("Close")}
          onClick={() => close("priority_call_line", line.ended_at)}
          className="ml-auto flex size-8 shrink-0 items-center justify-center rounded text-sol-text-dim hover:bg-sol-bg-highlight hover:text-sol-text [@media(pointer:coarse)]:size-11"
        >
          <X className="size-3.5" aria-hidden />
        </button>
      </div>
      {state === "listening" ? (
        <p className="flex items-center gap-2 pb-2 pl-[7px] pr-3 text-meta text-sol-text-dim">
          <span className="flex w-5 shrink-0 justify-center"><Loader2 className="size-3 animate-spin" aria-hidden /></span>
          {t("Reading it for your priorities")}
        </p>
      ) : changed.length === 0 ? (
        <p className="pb-2 pl-[35px] pr-3 text-meta text-sol-text-dim">{t("Nothing in it for your priorities")}</p>
      ) : (
        <ul data-call-changed className="px-1 pb-1">
          {changed.map((c) => <ChangedPriority key={c.id} id={c.id} started={c.started} call={call} />)}
          {mockV === "c" && (
            <li className="mt-0.5 border-t border-sol-border/50 pt-0.5">
              {mockPressed ? (
                <span className="flex min-h-8 items-center gap-2 px-[3px] text-ui"><span className="flex w-5 shrink-0 justify-center"><MessagesSquare aria-hidden className="size-3.5 text-sol-blue" /></span><SessionChip id={mockPressed} /></span>
              ) : (
              <button type="button" className="group/changed flex min-h-8 w-full min-w-0 items-center gap-2 rounded px-[3px] pr-2 text-left text-ui text-sol-blue hover:bg-sol-bg-highlight">
                <span className="flex w-5 shrink-0 justify-center"><MessagesSquare aria-hidden className="size-3.5" /></span>
                <span className="min-w-0 truncate font-medium">{t("Discuss reshaping my priorities")}</span>
                <ChevronRight aria-hidden className="ml-auto size-3.5 shrink-0 opacity-0 group-hover/changed:opacity-100" />
              </button>)}
            </li>
          )}
        </ul>
      )}
    </section>
  );
}

/** One priority the call changed: its rank and title (the store's row; its id until the list holds it), New when the call started it, the whole line opening its page at the call. */
function ChangedPriority({ id, started, call }: { id: string; started: boolean; call: string }) {
  const t = useT();
  const row = usePriorityDetail(id);
  // One the list does not hold (a hidden workspace's, or one the call just started) is fed by itself until it is held.
  useSyncPriorityDetail(row ? null : id);
  return (
    <li>
      <Link
        href={atCall(id, call)}
        data-call-changed-priority={id}
        className="group/changed flex min-h-8 min-w-0 items-center gap-2 rounded px-[3px] pr-2 text-ui text-sol-text no-underline hover:bg-sol-bg-highlight [@media(pointer:coarse)]:min-h-11"
      >
        <span className="flex w-5 shrink-0 justify-center">
          {row?.rank != null
            ? <span data-rank={row.rank} className={cn("inline-grid size-4 place-items-center rounded-full text-mark font-semibold leading-none tabular-nums", RANK_FILL)}>{row.rank}</span>
            : <Target aria-hidden className="size-3.5 text-sol-text-dim" />}
        </span>
        <span className="min-w-0 truncate">{row?.title ?? id}</span>
        {started && <span data-call-new className="shrink-0 rounded bg-sol-cyan/15 px-1.5 text-meta font-medium text-sol-cyan">{t("New")}</span>}
        <ChevronRight aria-hidden className="ml-auto size-3.5 shrink-0 text-sol-text-dim opacity-0 group-hover/changed:opacity-100 [@media(pointer:coarse)]:opacity-100" />
      </Link>
    </li>
  );
}
