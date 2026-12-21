"use client";

// What a decision came from and where its work stands, said the same way on
// every surface that draws a card: the document page, the queue card, the
// session dock and the line's decision.
//
//   Source  the words a person typed that set the work going (or the call, the
//           error, the task as filed), whole, with who and when, one click from
//           the message itself; then every hop from there to this card.
//   Step    which flow, which numbered step of it this card is, what that step
//           is waiting on, and what runs after the answer.
//
// The origin is resolved on the server (convex lib/decisionOrigin) and rides the
// decision's detail row; the step is read from the run the card pauses.

import Link from "next/link";
import { lazy, Suspense, useState } from "react";
import { ArrowUpRight, ChevronDown, ChevronUp, GitBranch, MessageSquareQuote, Phone, ListTodo, Bot, User } from "lucide-react";
import { originByline, originLine, type DecisionOrigin, type DecisionOriginHop, type DecisionOriginRaw } from "@codecast/shared/contracts/decisionOrigin";
import { entityRoute } from "@codecast/shared/entities";
import { useTrackedStore } from "../../store/inboxStore";
import { orWords, useDecisionFlowPlace, useDecisionOrigin, type SourceDecision } from "../../lib/decisionSource";
import { formatTimeAgo } from "../../lib/messageNavigator";
import { runHref } from "../../lib/decisionLinks";
import { openSessionAtMessage, isOnThreadRoute } from "../../lib/openSessionAtMessage";
import { useCoarseNow } from "../../hooks/useCoarseNow";
import { FlowContextOf } from "../FlowContext";
import { MarkdownRenderer } from "../tools/MarkdownRenderer";
import { useT } from "../../hooks/useI18n";

type Decision = SourceDecision;

// Loaded when a line card shows it: it brings the line's finding readers, and the
// command palette reaches this file at boot through the entity cards.
const OriginTrail = lazy(() => import("../line/widgets/OriginTrail").then((m) => ({ default: m.OriginTrail })));

/** The full source and step panel, for the decision's own page. */
export function DecisionSource({ decision, className = "" }: { decision: Decision; className?: string }) {
  const t = useT();
  const origin = useDecisionOrigin(decision._id);
  const flow = useDecisionFlowPlace(decision);
  const fromSignal = useFromSignal(decision, origin);
  return (
    <section className={`decision-source rounded-lg border border-sol-border/50 bg-sol-bg-alt/20 ${className}`} data-decision-source>
      <SourceHead label={t("Source")} />
      <div className="px-3 pb-3">
        {fromSignal
          ? <div className="lw-widget"><Suspense fallback={<NoRaw origin={undefined} />}><OriginTrail decision={decision._id} /></Suspense></div>
          : origin?.raw ? <RawQuote raw={origin.raw} full /> : <NoRaw origin={origin} />}
        {origin && origin.hops.length > 0 && <OriginPath hops={origin.hops} decision={decision} flowName={flow?.name} className="mt-2.5" />}
      </div>
      {flow && (
        <>
          <SourceHead label={t("Where it is")} />
          <div className="px-3 pb-3 space-y-2">
            <StepLine flow={flow} decision={decision} big />
            <FlowContextOf run={flow.run} focus={{ decisionId: decision._id, nodeId: decision.gate_node_id }} />
          </div>
        </>
      )}
    </section>
  );
}

/** Two lines for a card in a list: the source's words, then the step. Each opens to the whole. */
export function DecisionSourceLines({ decision, className = "" }: { decision: Decision; className?: string }) {
  const t = useT();
  const origin = useDecisionOrigin(decision._id);
  const flow = useDecisionFlowPlace(decision);
  const fromSignal = useFromSignal(decision, origin);
  const [open, setOpen] = useState(false);
  if (!origin?.raw && !flow && !fromSignal) return null;
  return (
    <div className={`decision-source-lines space-y-1 text-meta ${className}`} data-decision-source-lines>
      {fromSignal ? (
        <div className="lw-widget"><Suspense fallback={<NoRaw origin={undefined} />}><OriginTrail decision={decision._id} folded /></Suspense></div>
      ) : origin?.raw ? (
        <div className="flex items-start gap-1.5 min-w-0">
          <span className="shrink-0 pt-px text-sol-text-dim uppercase tracking-wide text-meta font-semibold w-12">{t("Source")}</span>
          <div className="min-w-0 flex-1">
            {open ? <RawQuote raw={origin.raw} full /> : (
              <button type="button" onClick={() => setOpen(true)} className="block w-full text-left min-w-0 group" title={t("Show the whole source")} data-source-expand>
                <span className="text-sol-text-muted">{originByline(origin.raw)}{" · "}{formatTimeAgo(origin.raw.at)}: </span>
                <span className="text-sol-text line-clamp-2 [overflow-wrap:anywhere] group-hover:text-sol-blue">“{originLine(origin.raw)}”</span>
              </button>
            )}
            {open && <button type="button" onClick={() => setOpen(false)} className="mt-1 inline-flex items-center gap-0.5 text-sol-text-dim hover:text-sol-text"><ChevronUp className="w-3 h-3" />{t("Less")}</button>}
          </div>
        </div>
      ) : null}
      {flow && (
        <div className="flex items-start gap-1.5 min-w-0">
          <span className="shrink-0 pt-px text-sol-text-dim uppercase tracking-wide text-meta font-semibold w-12">{t("Step")}</span>
          <StepLine flow={flow} decision={decision} />
        </div>
      )}
    </div>
  );
}

function useFromSignal(decision: Decision, origin: DecisionOrigin | undefined): boolean {
  const source = useTrackedStore([(s) => (decision.task_id ? (s.tasks as any)[decision.task_id]?.source : undefined)]);
  const taskSource = decision.task_id ? (source.tasks as any)[decision.task_id]?.source : undefined;
  const hopSource = origin?.hops.find((h): h is Extract<DecisionOriginHop, { kind: "task" }> => h.kind === "task")?.source;
  return (taskSource ?? hopSource) === "signal";
}

function SourceHead({ label }: { label: string }) {
  return <div className="px-3 pt-2.5 pb-1.5 text-meta font-semibold uppercase tracking-wider text-sol-text-dim">{label}</div>;
}


function rawHref(raw: DecisionOriginRaw): string | null {
  if (raw.kind === "message") return `/conversation/${raw.conversation_id}#msg-${raw.message_id}`;
  if (raw.kind === "call") return `/calls/${raw.call_id}`;
  return raw.task_short_id ? entityRoute("task", raw.task_short_id) : null;
}

/** The raw thing, whole: who, when, where, then their words as they wrote them. Long words fold to a screen, one click from all of them. */
function RawQuote({ raw, full }: { raw: DecisionOriginRaw; full?: boolean }) {
  const t = useT();
  const now = useCoarseNow(60_000);
  const [all, setAll] = useState(false);
  const text = raw.kind === "call" ? raw.summary ?? raw.title ?? "" : raw.text;
  const long = text.length > 900 || text.split("\n").length > 14;
  const href = rawHref(raw);
  const Icon = raw.kind === "call" ? Phone : raw.kind === "task" ? ListTodo : MessageSquareQuote;
  return (
    <figure className="m-0 rounded-md border-l-2 border-sol-violet/60 bg-sol-bg/60 pl-3 pr-2 py-2" data-source-raw={raw.kind}>
      <figcaption className="flex items-center gap-1.5 flex-wrap text-meta text-sol-text-muted">
        <Icon className="w-3.5 h-3.5 shrink-0 text-sol-violet" aria-hidden />
        <span className="font-medium text-sol-text">{raw.kind === "message" ? raw.by_name ?? t("A person") : raw.kind === "call" ? t("Call") : raw.by_name ?? t("Task")}</span>
        {raw.kind === "message" && raw.conversation_title && <span className="min-w-0 truncate">{t("in {title}", { title: raw.conversation_title })}</span>}
        {raw.kind === "call" && raw.title && <span className="min-w-0 truncate">{raw.title}</span>}
        {raw.kind === "task" && <span>{t("filed {task}", { task: raw.task_short_id ?? t("the task") })}</span>}
        <span className="text-sol-text-dim tabular-nums" title={new Date(raw.at).toLocaleString()}>{formatTimeAgo(raw.at, now)}</span>
        {href && (
          <Link
            href={href}
            className="ml-auto inline-flex items-center gap-0.5 text-sol-text-dim hover:text-sol-blue no-underline"
            onClick={(e) => {
              if (raw.kind !== "message" || !isOnThreadRoute() || e.metaKey || e.ctrlKey || e.shiftKey || e.button !== 0) return;
              e.preventDefault();
              openSessionAtMessage(raw.conversation_id, raw.message_id, raw.at);
            }}
            data-source-open
          >
            {raw.kind === "message" ? t("Open the message") : raw.kind === "call" ? t("Open the call") : t("Open the task")}<ArrowUpRight className="w-3 h-3" />
          </Link>
        )}
      </figcaption>
      <div className={`mt-1.5 text-[13px] leading-relaxed text-sol-text [overflow-wrap:anywhere] ${long && !all ? "max-h-72 overflow-hidden [mask-image:linear-gradient(to_bottom,black_80%,transparent)]" : ""}`}>
        {full ? <MarkdownRenderer content={text} /> : <span className="whitespace-pre-wrap">{text}</span>}
      </div>
      {long && (
        <button type="button" onClick={() => setAll((v) => !v)} className="mt-1 inline-flex items-center gap-0.5 text-meta text-sol-text-dim hover:text-sol-text" data-source-all>
          {all ? <><ChevronUp className="w-3 h-3" />{t("Show less")}</> : <><ChevronDown className="w-3 h-3" />{t("Show all of it")}</>}
        </button>
      )}
      {(raw.kind === "message" || raw.kind === "task") && raw.truncated && (
        <div className="mt-1 text-meta text-sol-text-dim">{raw.kind === "message" ? t("Longer than shown here; the rest is in the message.") : t("Longer than shown here; the rest is in the task.")}</div>
      )}
    </figure>
  );
}

function NoRaw({ origin }: { origin: DecisionOrigin | undefined }) {
  const t = useT();
  if (origin === undefined) return <div className="text-meta text-sol-text-dim">{t("Finding where this started")}</div>;
  const hidden = origin.hops.some((h) => h.kind === "session" && !h.readable) || origin.hops.some((h) => h.kind === "call" && !h.title);
  if (origin.exhausted) return <div className="text-meta text-sol-text-dim">{t("No person's words found within the sessions this card reaches.")}</div>;
  return <div className="text-meta text-sol-text-dim">{hidden ? t("It started somewhere you cannot open.") : t("No person's words start this chain: an agent began it on its own.")}</div>;
}

/** Every hop from the raw thing to this card, in order, each one click away. */
function OriginPath({ hops, decision, flowName: flow, className = "" }: { hops: DecisionOriginHop[]; decision: Decision; flowName?: string; className?: string }) {
  const t = useT();
  const items: Array<{ key: string; icon: React.ComponentType<{ className?: string }>; label: string; ref?: string; href?: string | null; title: string }> = [];
  for (const h of hops) {
    if (h.kind === "session") items.push({ key: `s:${h.conversation_id}`, icon: h.launched ? Bot : User, label: h.readable ? h.title || t("Untitled session") : t("A session you cannot open"), href: h.readable ? `/conversation/${h.conversation_id}` : null, title: h.launched ? t("A session a program started") : t("A session a person drove") });
    else if (h.kind === "call") items.push({ key: `c:${h.call_id}`, icon: Phone, label: h.title || t("Call"), href: `/calls/${h.call_id}`, title: t("The call it came from") });
    else items.push({ key: `t:${h.short_id ?? h.title}`, icon: ListTodo, label: h.title, ref: h.short_id, href: h.short_id ? entityRoute("task", h.short_id) : null, title: t("The task the work was filed as") });
  }
  if (decision.workflow_run_id) items.push({ key: "run", icon: GitBranch, label: flow ? t("{flow} run", { flow }) : t("Run"), href: runHref(decision.workflow_run_id), title: t("The run that asked") });
  items.push({ key: "this", icon: MessageSquareQuote, label: decision.status === "pending" ? t("This decision") : t("This decision (answered)"), ref: decision.short_id, title: t("You are here") });
  return (
    <ol className={`flex flex-wrap items-center gap-y-1 text-meta ${className}`} aria-label={t("How it got here")} data-source-path>
      {items.map((it, i) => {
        const body = <><it.icon className="w-3 h-3 shrink-0" /><span className="truncate max-w-[18rem]">{it.label}</span>{it.ref && <span className="font-mono text-sol-text-dim">{it.ref}</span>}</>;
        const cls = `inline-flex items-center gap-1 px-1.5 py-0.5 rounded-md border min-w-0 ${it.key === "this" ? "border-sol-blue/40 bg-sol-blue/10 text-sol-text" : "border-sol-border/60 text-sol-text-muted hover:text-sol-text hover:bg-sol-bg-alt"}`;
        return (
          <li key={it.key} className="flex items-center min-w-0">
            {i > 0 && <span className="px-1 text-sol-text-dim" aria-hidden>→</span>}
            {it.href ? <Link href={it.href} className={`${cls} no-underline`} title={it.title}>{body}</Link> : <span className={cls} title={it.title}>{body}</span>}
          </li>
        );
      })}
    </ol>
  );
}

const STATE_TONE: Record<string, string> = { waiting: "text-sol-orange", live: "text-sol-cyan", done: "text-sol-green", failed: "text-sol-red", next: "text-sol-text-dim" };

/** "Change · step 11: Decide · waiting on this answer · next: Ship, Revise or ends: Dropped", with a dot per step reached. */
function StepLine({ flow, decision, big }: { flow: NonNullable<ReturnType<typeof useDecisionFlowPlace>>; decision: Decision; big?: boolean }) {
  const t = useT();
  const p = flow.place;
  const pending = decision.status === "pending";
  const next = p?.next.slice(0, 4) ?? [];
  return (
    <div className={`min-w-0 flex items-center gap-x-1.5 gap-y-1 flex-wrap ${big ? "text-[13px]" : "text-meta"}`} data-source-step={p ? `${p.step}/${p.reached}` : undefined}>
      <Link href={runHref(flow.run._id)} className="inline-flex items-center gap-1 font-medium text-sol-violet hover:underline no-underline" title={t("Open the run")}><GitBranch className="w-3.5 h-3.5" />{flow.name}</Link>
      {p ? (
        <>
          <span className="text-sol-text-dim">·</span>
          <span className="text-sol-text"><span className="tabular-nums">{t("step {n}", { n: p.step })}</span>: <span className="font-medium">{p.label}</span></span>
          <StepDots step={p.step} total={p.reached} state={p.state} />
          <span className={STATE_TONE[p.state] ?? "text-sol-text-dim"}>{pending && p.state === "waiting" ? t("waiting on this answer") : flow.standing}</span>
          {next.length > 0 && <span className="text-sol-text-dim min-w-0">· {pending && next.length > 1 ? t("your answer picks:") : t("next:")}{" "}<span className="text-sol-text-muted">{orWords(next)}</span>{p.next.length > 4 ? ` (+${p.next.length - 4})` : ""}</span>}
        </>
      ) : <span className="text-sol-text-dim">· {flow.standing}</span>}
    </div>
  );
}

function StepDots({ step, total, state }: { step: number; total: number; state: string }) {
  if (total > 24) return null;
  return (
    <span className="inline-flex items-center gap-0.5" aria-hidden>
      {Array.from({ length: total }, (_, i) => (
        <i key={i} className={`block w-1.5 h-1.5 rounded-full ${i + 1 < step ? "bg-sol-green/70" : i + 1 === step ? (state === "waiting" ? "bg-sol-orange" : state === "failed" ? "bg-sol-red" : "bg-sol-cyan") : "bg-sol-border"}`} />
      ))}
    </span>
  );
}
