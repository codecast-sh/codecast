"use client";

// What a decision came from and where its work stands, said the same way on
// every surface that draws a card: the document page, the queue card, the
// session dock and the line's decision.
//
//   Source  every handoff from the words that set the work going down to this
//           card, each in the words it was made in: what a person typed, the
//           brief an agent passed on, the task as filed. A line fix opens on
//           the finding it came from instead.
//   Step    the whole flow as a track, the station this card is, what it waits
//           on, and where each answer sends the run.
//
// The origin is resolved on the server (convex lib/decisionOrigin) and rides the
// decision's detail row; the step is read from the run the card pauses.

import Link from "next/link";
import { Suspense, useMemo, useState } from "react";
import { ArrowDown, ArrowUpRight, Bot, Check, GitBranch, ListTodo, MessageSquare, Phone, X } from "lucide-react";
import { originGap, originSteps, type DecisionOrigin, type DecisionOriginHop, type DecisionOriginStep } from "@codecast/shared/contracts/decisionOrigin";
import { entityRoute } from "@codecast/shared/entities";
import { useInboxStore, useTrackedStore } from "../../store/inboxStore";
import { teamMembersOf } from "../../lib/activeTeam";
import { lazyNamed } from "../../lib/lazyNamed";
import { stepNext, useDecisionFlowPlace, useDecisionOrigin, type DecisionFlowPlace, type SourceDecision } from "../../lib/decisionSource";
import { stationItems } from "../../lib/flowContext";
import { formatTimeAgo } from "../../lib/messageNavigator";
import { runHref } from "../../lib/decisionLinks";
import { openSessionAtMessage, isOnThreadRoute } from "../../lib/openSessionAtMessage";
import { useCoarseNow } from "../../hooks/useCoarseNow";
import { AuthorAvatar } from "../entityDisplay";
import { MarkdownBlocks } from "../tools/MarkdownRenderer";
import { QUOTED_MD_REMARK_PLUGINS } from "../../lib/markdownPlugins";
import { useT } from "../../hooks/useI18n";
import "./decisionSource.css";

type Decision = SourceDecision;

// Loaded when a line card shows it: it brings the line's finding readers, and the
// command palette reaches this file at boot through the entity cards.
const OriginTrail = lazyNamed(() => import("../line/widgets/OriginTrail"), "OriginTrail");

/** The full source and step, for the decision's own page. */
export function DecisionSource({ decision, className = "" }: { decision: Decision; className?: string }) {
  const t = useT();
  const origin = useDecisionOrigin(decision._id);
  const flow = useDecisionFlowPlace(decision);
  const fromSignal = useFromSignal(decision, origin);
  const steps = useMemo(() => (origin ? originSteps(origin) : []), [origin]);
  return (
    <section className={`dsrc ${className}`} data-decision-source>
      <h2 className="dsrc-head">{t("What started this")}</h2>
      {fromSignal
        ? <div className="lw-widget"><Suspense fallback={<NoRaw origin={undefined} />}><OriginTrail decision={decision._id} /></Suspense></div>
        : (
          <>
            <NoRaw origin={origin} steps={steps} />
            {steps.length > 0 && <ol className="dsrc-steps">{steps.map((s) => <Step key={s.key} s={s} />)}</ol>}
          </>
        )}
      {flow && (
        <>
          <h2 className="dsrc-head dsrc-head-next">{t("Where it is now")}</h2>
          <FlowTrack flow={flow} decision={decision} />
        </>
      )}
    </section>
  );
}

/** The same two facts on a card among others: the words that started it, then the step. The words open in place. */
export function DecisionSourceLines({ decision, className = "" }: { decision: Decision; className?: string }) {
  const origin = useDecisionOrigin(decision._id);
  const flow = useDecisionFlowPlace(decision);
  const fromSignal = useFromSignal(decision, origin);
  const lead = useMemo(() => (origin ? originSteps(origin).find((s) => s.lead) : undefined), [origin]);
  if (!lead && !flow && !fromSignal) return null;
  return (
    <div className={`dsrc dsrc-card ${className}`} data-decision-source-lines>
      {fromSignal
        ? <div className="lw-widget"><Suspense fallback={<NoRaw origin={undefined} />}><OriginTrail decision={decision._id} folded /></Suspense></div>
        : lead ? <ol className="dsrc-steps"><Step s={lead} /></ol> : null}
      {flow && <FlowTrack flow={flow} decision={decision} />}
    </div>
  );
}

function useFromSignal(decision: Decision, origin: DecisionOrigin | undefined): boolean {
  const source = useTrackedStore([(s) => (decision.task_id ? (s.tasks as any)[decision.task_id]?.source : undefined)]);
  const taskSource = decision.task_id ? (source.tasks as any)[decision.task_id]?.source : undefined;
  const hopSource = origin?.hops.find((h): h is Extract<DecisionOriginHop, { kind: "task" }> => h.kind === "task")?.source;
  return (taskSource ?? hopSource) === "signal";
}

const GLYPH = { message: MessageSquare, call: Phone, brief: Bot, task: ListTodo, session: MessageSquare } as const;

function stepHref(open: DecisionOriginStep["open"]): string | null {
  if (!open) return null;
  if (open.kind === "session") return `/conversation/${open.id}${open.message_id ? `#msg-${open.message_id}` : ""}`;
  return open.kind === "call" ? `/calls/${open.id}` : entityRoute("task", open.id);
}

/** Who did what, as a sentence's subject and verb; the words themselves follow it. */
function useStepWords(s: DecisionOriginStep): { who: string; did: string; what?: string } {
  const t = useT();
  if (s.kind === "message") return { who: s.by ?? t("A person"), did: t("typed in"), what: s.title ?? t("a session") };
  if (s.kind === "call") return { who: t("Call"), did: "", what: s.title ?? (s.open ? undefined : t("you cannot open it")) };
  if (s.kind === "brief") return { who: s.by ?? t("An agent"), did: s.by ? t("(agent) told") : t("told"), what: s.title ?? t("a new session") };
  if (s.kind === "task") return { who: s.agent ? t("An agent") : s.by ?? (s.person ? t("A person") : t("Task")), did: s.agent || s.by || s.person ? t("filed") : "", what: s.title };
  return { who: s.agent ? t("Agent session") : t("Session"), did: "", what: s.title ?? (s.open ? t("untitled") : t("you cannot open it")) };
}

/** One handoff: who, when and where, then the words whole. Long words fold, one press from all of them. */
function Step({ s }: { s: DecisionOriginStep }) {
  const t = useT();
  const now = useCoarseNow(60_000);
  const [all, setAll] = useState(false);
  const avatar = useInboxStore((st) => {
    if (!s.by_user_id) return undefined;
    const m = teamMembersOf(st).find((x: any) => String(x?._id) === s.by_user_id) ?? (String(st.currentUser?._id) === s.by_user_id ? (st.currentUser as any) : undefined);
    return (m?.image || m?.github_avatar_url) as string | undefined;
  });
  const { who, did, what } = useStepWords(s);
  const long = !!s.text && (s.text.length > (s.lead ? 700 : 320) || s.text.split("\n").length > (s.lead ? 10 : 5));
  const href = stepHref(s.open);
  const Glyph = GLYPH[s.kind];
  const open = s.open;
  return (
    <li className="dsrc-step" data-source-step={s.kind} data-lead={s.lead ? "" : undefined} data-words={s.text ? "" : undefined}>
      <span className="dsrc-face" data-agent={s.agent ? "" : undefined} aria-hidden>{s.kind === "message" ? <AuthorAvatar name={s.by} avatar={avatar} size="100%" /> : <Glyph />}</span>
      <div className="min-w-0">
        <div className="dsrc-by">
          <b>{who}</b>{did && <span>{did}</span>}{what && <span className="dsrc-what">{what}</span>}
          {s.ref && <span className="font-mono text-sol-text-dim">{s.ref}</span>}
          {s.at != null && <time dateTime={new Date(s.at).toISOString()} title={new Date(s.at).toLocaleString()}>{formatTimeAgo(s.at, now)}</time>}
          {href && (
            <Link
              href={href}
              className="dsrc-open"
              onClick={(e) => {
                if (open?.kind !== "session" || !open.message_id || !isOnThreadRoute() || e.metaKey || e.ctrlKey || e.shiftKey || e.button !== 0) return;
                e.preventDefault();
                openSessionAtMessage(open.id, open.message_id, open.at);
              }}
              data-source-open
            >{t("Open")}<ArrowUpRight className="w-3.5 h-3.5" /></Link>
          )}
        </div>
        {s.text && (
          <div className="dsrc-words" data-folded={long && !all ? "" : undefined}>
            <div className="prose prose-invert prose-sm max-w-none"><MarkdownBlocks content={s.text} remarkPlugins={QUOTED_MD_REMARK_PLUGINS} /></div>
          </div>
        )}
        {long && <button type="button" className="dsrc-all" onClick={() => setAll((v) => !v)} aria-expanded={all} data-source-all>{all ? t("Show less") : t("Read all of it")}</button>}
        {s.truncated && (all || !long) && <div className="dsrc-note">{t("The rest is in the original.")}</div>}
      </div>
    </li>
  );
}

/** Says why no person's words open the source; nothing when they do. */
function NoRaw({ origin, steps = [] }: { origin: DecisionOrigin | undefined; steps?: DecisionOriginStep[] }) {
  const t = useT();
  const gap = origin ? originGap(origin, steps) : "Finding where this started";
  return gap ? <p className="dsrc-none">{t(gap)}</p> : null;
}

/** The flow's stations in order, this card's one named large, and where each answer goes. */
function FlowTrack({ flow, decision }: { flow: DecisionFlowPlace; decision: Decision }) {
  const t = useT();
  const p = flow.place;
  const { stations, ahead, focus } = flow.ctx;
  const items = useMemo(() => stationItems(stations), [stations]);
  const next = p && stepNext(p);
  const waiting = decision.status === "pending" && p?.state === "waiting";
  return (
    <div className="dsrc-flow" data-source-flow={p ? `${p.step}/${p.reached}` : undefined}>
      <div className="dsrc-now">
        <span className="dsrc-now-name">{p ? p.label : flow.standing}</span>
        {p && <span className="dsrc-now-state" data-state={p.state}>{waiting ? t("waiting on this answer") : flow.standing}</span>}
        <Link href={runHref(flow.run._id)} className="dsrc-run"><GitBranch className="w-4 h-4" />{p ? t("step {n} of the {flow} flow", { n: p.step, flow: flow.name }) : flow.name}</Link>
      </div>
      {items.length > 0 && (
        <ol className="dsrc-track">
          {items.map((it) => {
            const from = it.kind === "one" ? it.index : it.from, to = it.kind === "one" ? it.index : it.to;
            const s = stations[from], here = focus >= from && focus <= to;
            const state = it.kind === "one" ? s.state : it.state;
            const label = it.kind === "one" ? s.label : `${it.name} ×${to - from + 1}`;
            const body = <><i className="dsrc-dot">{state === "done" && !here ? <Check /> : state === "failed" ? <X /> : null}</i><span>{label}</span></>;
            return (
              <li key={`${s.id}:${from}`} className="dsrc-stop" data-state={state} data-here={here ? "" : undefined} aria-current={here ? "step" : undefined}>
                {here ? <span title={label}>{body}</span> : <Link href={(it.kind === "one" && s.href) || runHref(flow.run._id)} title={label}>{body}</Link>}
              </li>
            );
          })}
          {!next?.picks && ahead.map((s) => <li key={`ahead:${s.id}`} className="dsrc-stop" data-state="next"><span title={s.label}><i className="dsrc-dot" /><span>{s.label}</span></span></li>)}
        </ol>
      )}
      {next && (
        <div className="dsrc-next">
          <ArrowDown className="w-4 h-4" aria-hidden />
          <span>{next.picks ? t("Your answer sends it to") : t("Then")}</span>
          {p!.next.map((n) => <b key={n}>{n}</b>)}
        </div>
      )}
    </div>
  );
}
