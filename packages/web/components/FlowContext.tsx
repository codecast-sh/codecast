"use client";

// The flow around anything a run made (lib/flowContext): the flow's name, every
// station in order with its state, where the run stands, which station the
// viewer is on, and arrows that step to the station before or after. Mounted on
// a station's session, a gate's decision, a task and a run's card, so the whole
// flow is in view wherever a person meets one of its pieces.

import Link from "next/link";
import { useRouter } from "next/navigation";
import { useLayoutEffect, useMemo, useRef, useState } from "react";
import { CheckCircle2, ChevronLeft, ChevronRight, Circle, CircleDot, GitBranch, Loader2, Pause, X, XCircle } from "lucide-react";
import { flowName } from "@codecast/shared/contracts/flowPool";
import { useRunWorkflow, useSessionRun, useWorkflowRun } from "../hooks/useSyncWorkflows";
import { flowContext, flowOrigin, runStanding, sessionCarriesRun, stationItems, stepTarget, type FlowFocus, type FlowOrigin, type FlowStation, type StationItem, type StationState } from "../lib/flowContext";
import { compactAge } from "../lib/threadState";
import { formatRunDuration, outputFacts, scriptLine } from "../lib/workflowRun";
import { useCoarseNow } from "../hooks/useCoarseNow";
import { useInboxStore } from "../store/inboxStore";
import { focusDecisionCard, onDecisionLinkClick, runHref } from "../lib/decisionLinks";
import { useTaskRuns } from "../hooks/useSyncRuns";

const MARK: Record<StationState, { icon: React.ComponentType<{ className?: string }>; color: string; ring: string }> = {
  done: { icon: CheckCircle2, color: "text-sol-green", ring: "border-sol-green/40 bg-sol-green/10" },
  failed: { icon: XCircle, color: "text-sol-red", ring: "border-sol-red/40 bg-sol-red/10" },
  live: { icon: Loader2, color: "text-sol-cyan", ring: "border-sol-cyan/40 bg-sol-cyan/10" },
  waiting: { icon: Pause, color: "text-sol-orange", ring: "border-sol-orange/40 bg-sol-orange/10" },
  next: { icon: Circle, color: "text-sol-text-dim/60", ring: "border-sol-border bg-sol-bg-alt" },
};

/** The strip for a run by id: reads the run and the graph it ran from the store. Renders nothing for no run. */
export function FlowContext({ runId, focus, className }: { runId: string | null | undefined; focus?: FlowFocus; className?: string }) {
  const run = useWorkflowRun(runId);
  if (!run) return null;
  return <FlowContextOf run={run} focus={focus} className={className} />;
}

/** The strip for a run row the caller already holds. */
export function FlowContextOf({ run: given, focus: givenFocus, className }: { run: any; focus?: FlowFocus; className?: string }) {
  const router = useRouter();
  // Every run on the same task, oldest first: the strip flips between them in place, so an earlier attempt and the
  // one running now are each a click from the other.
  const taskRuns = useTaskRuns(given.task_id ?? null);
  const runs = useMemo(() => {
    const all = taskRuns.some((r: any) => r._id === given._id) ? taskRuns : [given, ...taskRuns];
    return [...all].sort((a: any, b: any) => (a.created_at ?? 0) - (b.created_at ?? 0));
  }, [taskRuns, given]);
  const [pickedId, setPickedId] = useState<string | null>(null);
  const run: any = runs.find((r: any) => r._id === pickedId) ?? given;
  const runIndex = runs.findIndex((r: any) => r._id === run._id);
  const focus = run._id === given._id ? givenFocus : undefined;
  // The graph the run executes (its pinned version): its stations' names, and whether the flow changed under it.
  const graph = useRunWorkflow(run);
  const ctx = useMemo(() => flowContext(run, graph, focus), [run, graph, focus?.conversationId, focus?.decisionId, focus?.nodeId]);
  const originId: string | undefined = run.task_origin_conversation_id;
  const originTitle = useInboxStore((s) => (originId ? ((s.sessions as any)[originId]?.title ?? (s.conversations as any)[originId]?.title) : undefined) as string | undefined);
  const origin = useMemo(() => flowOrigin(run, originTitle), [run.task_short_id, run.task_title, originId, originTitle]);
  // A station that ran no session (a command, a check) opens here, under the strip; one that did opens its page.
  const [peek, setPeek] = useState<number | null>(null);
  const [showAhead, setShowAhead] = useState(false);
  // Fan-outs a person opened; the one holding the station in view is always open.
  const [openGroups, setOpenGroups] = useState<Set<number>>(() => new Set());
  const items = useMemo(() => stationItems(ctx.stations), [ctx.stations]);
  const now = useCoarseNow(60_000);
  const pickRun = (i: number) => { const r: any = runs[i]; if (r) { setPeek(null); setPickedId(r._id === given._id ? null : r._id); } };
  const here = peek ?? ctx.focus;
  // The station in view is in view however narrow the pane: the row scrolls itself, never the page.
  const rowRef = useRef<HTMLOListElement>(null);
  useLayoutEffect(() => {
    const row = rowRef.current;
    const chip = row?.querySelector<HTMLElement>("[data-here]");
    if (!row || !chip) return;
    const left = chip.offsetLeft;
    if (left < row.scrollLeft || left + chip.offsetWidth > row.scrollLeft + row.clientWidth) row.scrollLeft = left - (row.clientWidth - chip.offsetWidth) / 2;
  }, [here, ctx.stations.length]);
  if (!ctx.stations.length) return null;
  const name = flowName({ label: graph?.label ?? run.workflow_label, name: graph?.name ?? run.workflow_name }) || "Flow";
  const prev = stepTarget(ctx, here, -1);
  const next = stepTarget(ctx, here, 1);
  // Your own station closes what is open; another one with a page opens it; one without opens here.
  const go = (i: number) => {
    const h = ctx.stations[i]?.href;
    if (i === ctx.focus && h) setPeek(null);
    else if (h) { setPeek(null); if (!(h.startsWith("/decisions/") && focusDecisionCard(h.slice("/decisions/".length)))) router.push(h); }
    else setPeek(i);
  };
  const standing = runStanding(run, ctx);
  const atHref = ctx.at >= 0 ? ctx.stations[ctx.at]?.href : undefined;
  const gateHref = run.status === "paused" && atHref?.startsWith("/decisions/") ? atHref : undefined;
  const open = peek != null ? ctx.stations[peek] : null;
  const alive = run.status === "running" || run.status === "paused" || run.status === "pending";
  const age = !alive && run.updated_at ? compactAge(now - run.updated_at) : null;
  const toggleGroup = (from: number) => setOpenGroups((g) => { const n = new Set(g); n.has(from) ? n.delete(from) : n.add(from); return n; });

  return (
    <nav
      className={`rounded-lg border border-sol-border/40 bg-sol-bg-alt/30 text-meta ${className ?? ""}`}
      aria-label={`${name} flow`}
      data-flow-context={run._id}
      onKeyDown={(e) => {
        if (e.key === "ArrowLeft" && prev >= 0) { e.preventDefault(); go(prev); }
        else if (e.key === "ArrowRight" && next >= 0) { e.preventDefault(); go(next); }
        else if (e.key === "Escape" && open) { e.stopPropagation(); setPeek(null); }
      }}
    >
      {/* One row: the run's facts, then its stations. A pane too narrow for both puts the stations on a line of their own rather than squeezing them away. */}
      <div className="flex flex-wrap items-center gap-x-1.5 pl-2 pr-1 py-1 min-w-0">
        <div className="flex items-center gap-1.5 min-w-0 max-w-full">
          <GitBranch className="w-3.5 h-3.5 shrink-0 text-sol-violet" />
          <Link href={runHref(run._id)} className="min-w-0 max-w-[16rem] truncate font-medium text-sol-violet hover:underline" title={`${name} · open the run`}>{name}</Link>
          {gateHref ? (
            // "waiting at Decide" leads to the decision: its card on this page when the page draws it, else its page.
            <Link href={gateHref} onClick={onDecisionLinkClick(gateHref)} className={`shrink-0 max-w-[12rem] truncate hover:underline ${MARK[standing.state].color}`} title={`${standing.words} · open the decision`} data-flow-gate-link>{standing.words}</Link>
          ) : (
            <span className={`shrink-0 max-w-[12rem] truncate ${MARK[standing.state].color}`} title={standing.words}>{standing.words}</span>
          )}
          {age && <span className="shrink-0 tabular-nums text-sol-text-dim" title={new Date(run.updated_at).toLocaleString()}>{age} ago</span>}
          {ctx.lineChanged && (
            <span className="shrink-0 whitespace-nowrap text-sol-orange" title="This run ran an earlier version of the flow; its stations are the ones it ran" data-line-changed>
              · older flow
            </span>
          )}
          {runs.length > 1 && (
            <span className="flex items-center shrink-0 text-sol-text-dim" data-flow-runs>
              <button type="button" onClick={() => pickRun(runIndex - 1)} disabled={runIndex <= 0} className="p-0.5 rounded hover:text-sol-text hover:bg-sol-bg-alt disabled:opacity-30" aria-label="Earlier run" title="Earlier run"><ChevronLeft className="w-3 h-3" /></button>
              <span className="tabular-nums whitespace-nowrap">run {runIndex + 1} of {runs.length}</span>
              <button type="button" onClick={() => pickRun(runIndex + 1)} disabled={runIndex >= runs.length - 1} className="p-0.5 rounded hover:text-sol-text hover:bg-sol-bg-alt disabled:opacity-30" aria-label="Later run" title="Later run"><ChevronRight className="w-3 h-3" /></button>
            </span>
          )}
        </div>
        <div className="flex items-center gap-0.5 min-w-0 flex-1 basis-[14rem]">
          <StepButton dir="prev" target={ctx.stations[prev]} onClick={() => go(prev)} />
          <ol ref={rowRef} className="relative min-w-0 flex-1 flex items-center gap-0 overflow-x-auto [scrollbar-width:none] [mask-image:linear-gradient(to_right,transparent,black_14px,black_calc(100%-14px),transparent)] px-2">
          {origin.map((o) => (
            <li key={o.key} className="flex items-center shrink-0" data-flow-origin={o.key}>
              <OriginChip o={o} />
              <span className="w-2.5 h-px shrink-0 bg-sol-border/60" aria-hidden />
            </li>
          ))}
          {items.map((it, k) => {
            const first = it.kind === "one" ? it.index : it.from;
            const join = k > 0
              ? <span className={`w-2.5 h-px shrink-0 ${ctx.stations[first].state === "next" ? "bg-sol-border/40" : "bg-sol-border"}`} aria-hidden />
              : null;
            if (it.kind === "one") {
              const s = ctx.stations[it.index];
              return (
                <li key={`${s.id}:${it.index}`} className="flex items-center shrink-0" data-station={s.id} data-focus={it.index === ctx.focus || undefined} data-here={it.index === here || undefined}>
                  {join}
                  <StationChip s={s} here={it.index === here} onPeek={() => setPeek(peek === it.index ? null : it.index)} />
                </li>
              );
            }
            const holdsHere = here >= it.from && here <= it.to;
            const expanded = holdsHere || openGroups.has(it.from);
            return (
              <li key={`group:${it.from}`} className="flex items-center shrink-0" data-station-group={it.name} data-here={holdsHere && !expanded ? true : undefined}>
                {join}
                <GroupChip it={it} expanded={expanded} here={holdsHere} onToggle={() => toggleGroup(it.from)} />
                {expanded && (
                  <span className="flex items-center shrink-0 ml-0.5 pl-0.5 border-l border-sol-border/50">
                    {ctx.stations.slice(it.from, it.to + 1).map((s, j) => {
                      const i = it.from + j;
                      return (
                        <span key={`${s.id}:${i}`} className="flex items-center shrink-0" data-station={s.id} data-focus={i === ctx.focus || undefined} data-here={i === here || undefined}>
                          <StationChip s={s} name={s.member} here={i === here} onPeek={() => setPeek(peek === i ? null : i)} />
                        </span>
                      );
                    })}
                  </span>
                )}
              </li>
            );
          })}
          {ctx.ahead.length > 0 && (
            <li className="flex items-center shrink-0" data-flow-ahead={ctx.ahead.length}>
              <span className="w-2.5 h-px shrink-0 bg-sol-border/40" aria-hidden />
              {showAhead && ctx.ahead.map((s, i) => (
                <span key={`${s.id}:ahead:${i}`} className="flex items-center shrink-0">
                  {i > 0 && <span className="w-2.5 h-px shrink-0 bg-sol-border/30" aria-hidden />}
                  <span className="inline-flex items-center gap-1 px-1.5 py-0.5 whitespace-nowrap text-sol-text-dim/70" title={`${s.label} · not reached yet`}>
                    <Circle className="w-3 h-3 shrink-0" />{s.label}
                  </span>
                </span>
              ))}
              <button type="button" onClick={() => setShowAhead((v) => !v)} className="ml-1 px-1.5 py-0.5 rounded-md text-sol-text-dim hover:text-sol-text hover:bg-sol-bg-alt whitespace-nowrap tabular-nums" aria-expanded={showAhead}>
                {showAhead ? "hide ahead" : `${ctx.ahead.length} ahead`}
              </button>
            </li>
          )}
          </ol>
          <StepButton dir="next" target={ctx.stations[next]} onClick={() => go(next)} />
        </div>
      </div>
      {open && <StationPeek s={open} onClose={() => setPeek(null)} />}
    </nav>
  );
}

function OriginChip({ o }: { o: FlowOrigin }) {
  return (
    <Link href={o.href} className="inline-flex items-center gap-1 px-1.5 py-0.5 rounded-md border border-dashed border-sol-border/60 whitespace-nowrap text-sol-text-muted hover:text-sol-text hover:bg-sol-bg-alt max-w-[14rem]" title={o.key === "session" ? `Where it started: ${o.label}` : `${o.ref}: ${o.label}`}>
      {o.ref ? <span className="font-mono text-sol-text-dim">{o.ref}</span> : <span className="truncate">{o.label}</span>}
    </Link>
  );
}

function StationChip({ s, name, here, onPeek }: { s: FlowStation; name?: string; here: boolean; onPeek: () => void }) {
  const m = MARK[s.state];
  const Icon = s.current && s.state !== "waiting" ? CircleDot : m.icon;
  const tone = here ? `${m.ring} text-sol-text font-medium` : "border-transparent text-sol-text-muted";
  const title = [s.segment && s.segment !== s.label ? `${s.segment} · ${s.label}` : s.label, s.current ? "the run is here" : null, s.href ? (s.href.startsWith("/decisions") ? "open the decision" : "open its session") : "show what it did"].filter(Boolean).join(" · ");
  const body = (
    <>
      <Icon className={`w-3.5 h-3.5 shrink-0 ${m.color}`} />
      {name ?? s.label}
      {s.visits && <span className="tabular-nums text-sol-text-dim" title={`Ran ${s.visits} times`}>×{s.visits}</span>}
    </>
  );
  const cls = `inline-flex items-center gap-1 px-1.5 py-0.5 rounded-md border whitespace-nowrap hover:bg-sol-bg-alt hover:text-sol-text ${tone}`;
  return s.href ? (
    <Link href={s.href} onClick={onDecisionLinkClick(s.href)} className={cls} title={title} aria-current={here ? "step" : undefined}>{body}</Link>
  ) : (
    <button type="button" onClick={onPeek} className={cls} title={title} aria-current={here ? "step" : undefined} aria-expanded={here}>{body}</button>
  );
}

/** A fan-out folded into one chip: its name, its worst member's state, and how many of its members finished. */
function GroupChip({ it, expanded, here, onToggle }: { it: Extract<StationItem, { kind: "group" }>; expanded: boolean; here: boolean; onToggle: () => void }) {
  const m = MARK[it.state];
  const total = it.to - it.from + 1;
  const tone = here && !expanded ? `${m.ring} text-sol-text font-medium` : "border-transparent text-sol-text-muted";
  return (
    <button
      type="button"
      onClick={onToggle}
      disabled={here}
      className={`inline-flex items-center gap-1 px-1.5 py-0.5 rounded-md border whitespace-nowrap hover:bg-sol-bg-alt hover:text-sol-text disabled:cursor-default ${tone}`}
      title={`${it.name}: ${it.done} of ${total} done${here ? "" : expanded ? " · hide them" : " · show each"}`}
      aria-expanded={expanded}
    >
      <m.icon className={`w-3.5 h-3.5 shrink-0 ${m.color}`} />
      {it.name}
      <span className="tabular-nums text-sol-text-dim">{it.done === total ? `×${total}` : `${it.done}/${total}`}</span>
    </button>
  );
}

/** A station that ran no session, read in place: when, how long, its verdict and what it printed. */
function StationPeek({ s, onClose }: { s: FlowStation; onClose: () => void }) {
  const now = useCoarseNow(30_000);
  const took = s.started_at ? formatRunDuration(s.started_at, s.completed_at, now) : null;
  return (
    <div className="mx-2 mb-2 rounded-md border border-sol-border/50 bg-sol-bg" data-station-peek={s.id}>
      <div className="flex items-center gap-2 px-2 py-1">
        <span className={`font-medium ${MARK[s.state].color}`}>{s.label}</span>
        {s.segment && s.segment !== s.label && <span className="text-sol-text-dim">{s.segment}</span>}
        {s.outcome && <span className="px-1 rounded bg-sol-bg-alt text-sol-text-muted">{s.outcome}</span>}
        {took && <span className="tabular-nums text-sol-text-dim">{took}</span>}
        {s.started_at && <span className="tabular-nums text-sol-text-dim">{new Date(s.started_at).toLocaleString([], { month: "short", day: "numeric", hour: "2-digit", minute: "2-digit" })}</span>}
        <button type="button" onClick={onClose} className="ml-auto p-0.5 rounded text-sol-text-dim hover:text-sol-text" aria-label="Close"><X className="w-3 h-3" /></button>
      </div>
      {s.output ? <PeekOutput output={s.output} /> : <div className="px-2 pb-2 text-sol-text-dim">{s.state === "next" ? "Not reached yet" : "Printed nothing"}</div>}
    </div>
  );
}

/** A station's output read the way a person reads it: its sentence first, its yes/no facts beside, the raw text on ask. */
function PeekOutput({ output }: { output: string }) {
  const [raw, setRaw] = useState(false);
  const sentence = scriptLine(output);
  const facts = useMemo(() => outputFacts(output).map((f) => ({ k: f.key, v: f.value })), [output]);
  const plain = !sentence || sentence === output;
  return (
    <div className="px-2 pb-2 space-y-1.5">
      {!plain && <p className="text-[12.5px] leading-snug text-sol-text">{sentence}</p>}
      {facts.length > 0 && (
        <div className="flex flex-wrap gap-1">
          {facts.map((f) => (
            <span key={f.k} className={`px-1.5 py-px rounded border text-meta ${f.v === false ? "border-sol-red/30 text-sol-red" : f.v === true ? "border-sol-green/30 text-sol-green" : "border-sol-border text-sol-text-muted"}`}>
              {typeof f.v === "boolean" ? `${f.v ? "" : "not "}${f.k}` : `${f.k} ${f.v}`}
            </span>
          ))}
        </div>
      )}
      {plain || raw
        ? <pre className="max-h-60 overflow-auto whitespace-pre-wrap break-words font-mono text-xs leading-snug text-sol-text-muted">{output}</pre>
        : null}
      {!plain && <button type="button" onClick={() => setRaw((v) => !v)} className="text-meta text-sol-text-dim hover:text-sol-text">{raw ? "Hide raw output" : "Raw output"}</button>}
    </div>
  );
}

function StepButton({ dir, target, onClick }: { dir: "prev" | "next"; target?: FlowStation; onClick: () => void }) {
  const Icon = dir === "prev" ? ChevronLeft : ChevronRight;
  const label = target ? `${dir === "prev" ? "Previous" : "Next"} station: ${target.label}` : dir === "prev" ? "No earlier station to open" : "No later station to open";
  return (
    <button type="button" onClick={onClick} disabled={!target} className="p-0.5 rounded text-sol-text-dim hover:text-sol-text hover:bg-sol-bg-alt disabled:opacity-30 disabled:hover:bg-transparent" title={label} aria-label={label}>
      <Icon className="w-3.5 h-3.5" />
    </button>
  );
}

/** The strip on a session's own page: the run it works in, as its own run, or as a station of its parent log's run,
 *  while `sessionCarriesRun` says the page still needs it. Asks the server only for a session that can be in one (it points at a run, or a parent spawned it). */
export function SessionFlowContext({ conversationId, ownRunId, parentId, isRunLog, className }: { conversationId: string; ownRunId?: string | null; parentId?: string | null; isRunLog?: boolean; className?: string }) {
  const run = useSessionRun(ownRunId || parentId ? conversationId : null, ownRunId);
  if (!run || !sessionCarriesRun(run, conversationId, isRunLog)) return null;
  return <FlowContextOf run={run} focus={{ conversationId }} className={className} />;
}
