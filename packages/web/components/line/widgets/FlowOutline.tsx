"use client";
// A flow read top to bottom (lib/line/flowOutline.ts): each stage with who does it, what it does and where it can send
// the work, a segment's steps inside it, every way the run ends short in one list, and the rules its own words set. A
// press on a stage opens its station panel (its whole prompt or script). The graph is one press away (FlowReader).
// The Flows view, an owned flow's page and the flow card in a conversation all read a flow this way.
import { memo, useMemo, useState } from "react";
import { Bot, Hammer, Octagon, Sparkles, SquareTerminal, User, Workflow, Columns2, type LucideIcon } from "lucide-react";
import { flowBySlug, type AppFlow } from "../../../lib/line/flowPool";
import { SHIPPED_FLOWS } from "../../../lib/line/shippedFlows.generated";
import { useFlowStations } from "../../../lib/line/flowStations";
import { flowOutline, loneStage, SESSION_WORDS, type OutlineEnd, type OutlineRoute, type OutlineStage, type OutlineWho } from "../../../lib/line/flowOutline";
import { useT } from "../../../hooks/useI18n";
import { FlowExplorer, FlowStationPanel } from "./FlowStationPanel";
import { NoSteps } from "./NoSteps";
import "./flowOutline.css";

const WHO: Record<OutlineWho, { icon: LucideIcon; word: string }> = {
  agent: { icon: Bot, word: "Agent session" },
  builder: { icon: Hammer, word: "The builder's session" },
  script: { icon: SquareTerminal, word: "Script" },
  person: { icon: User, word: "Person card" },
  call: { icon: Sparkles, word: "Model call" },
  together: { icon: Columns2, word: "In parallel" },
  segment: { icon: Workflow, word: "Segment" },
};

/** The outline, with the graph a press away. `pool`: the flows it was read from, where the ones its segments run are looked up. `described`: says
 *  the flow's description over it, except where its one stage says it. */
export const FlowReader = memo(function FlowReader({ flow, pool, described = false }: { flow: AppFlow; pool?: ReadonlyArray<AppFlow>; described?: boolean }) {
  const t = useT();
  const [graph, setGraph] = useState(false);
  const lone = useMemo(() => loneStage(flow), [flow]);
  if (!flow.nodes.length) return <>{described && flow.description ? <p className="flv-desc">{flow.description}</p> : null}<NoSteps /></>;
  return (
    <>
    {described && flow.description && (graph || !lone) ? <p className="flv-desc">{flow.description}</p> : null}
    <div className="fo-reader" data-flow-reader={flow.slug}>
      <div className="fo-mode" role="tablist" aria-label={t("How to show the flow")}>
        <button type="button" role="tab" aria-selected={!graph} onClick={() => setGraph(false)} data-flow-mode="outline">{t("Outline")}</button>
        <button type="button" role="tab" aria-selected={graph} onClick={() => setGraph(true)} data-flow-mode="graph">{t("Graph")}</button>
      </div>
      {graph ? <div className="lw-flow flv-diagram"><FlowExplorer flow={flow} pool={pool} /></div> : <FlowOutlineView flow={flow} pool={pool} />}
    </div>
    </>
  );
});

export function FlowOutlineView({ flow, pool }: { flow: AppFlow; pool?: ReadonlyArray<AppFlow> }) {
  const t = useT();
  const stations = useFlowStations(flow);
  const segmentWords = useMemo(() => (slug: string) => (pool && flowBySlug(pool, slug)?.description) ?? SHIPPED_FLOWS.find((f) => f.slug === slug)?.description ?? null, [pool]);
  const outline = useMemo(() => flowOutline(flow, stations, segmentWords), [flow, stations, segmentWords]);
  const [open, setOpen] = useState<string | null>(null);
  const toggle = (id: string) => setOpen((cur) => (cur === id ? null : id));
  const stops = outline.ends;
  // With one stage there is nowhere else an end could come from.
  const showFrom = outline.stages.length + outline.aside.length + outline.ways.length > 1;
  // A shipped flow's words load once, on its first reading: painting before them would push the page down as they land.
  if (!stations) return <div className="fo fo-loading" aria-busy="true" />;
  return (
    <div className="fo" data-flow-outline={flow.slug}>
      <ol className="fo-path">
        {outline.stages.map((s, i) => (
          <Stage key={s.id} stage={s} n={i + 1} flow={flow} pool={pool} open={open} onToggle={toggle} />
        ))}
        {outline.end ? (
          <li className="fo-stage fo-done">
            <span className="fo-dot" aria-hidden />
            <div className="fo-body"><span className="fo-end-name">{outline.end}</span></div>
          </li>
        ) : null}
      </ol>

      {outline.aside.length ? (
        <section className="fo-sec">
          <h3 className="fo-h">{t("Off the main path")}<span className="lw-num">{outline.aside.length}</span></h3>
          <ul className="fo-aside">
            {outline.aside.map((s) => <Stage key={s.id} stage={s} flow={flow} pool={pool} open={open} onToggle={toggle} />)}
          </ul>
        </section>
      ) : null}

      {outline.ways.map((w) => (
        <section key={w.when} className="fo-sec">
          <h3 className="fo-h">{t("Another way through")}<span className="fo-way">{w.when}</span><span className="lw-num">{w.stages.length}</span></h3>
          <ul className="fo-aside">
            {w.stages.map((s) => <Stage key={s.id} stage={s} flow={flow} pool={pool} open={open} onToggle={toggle} />)}
          </ul>
        </section>
      ))}

      {stops.length ? (
        <section className="fo-sec">
          <h3 className="fo-h">{t("Ways it can stop")}<span className="lw-num">{stops.length}</span></h3>
          {/* Grouped by what the end means for the change, each group under its own name in place of a colour key. */}
          {(["stop", "machine", "end"] as const).map((tone, _, tones) => {
            const ofTone = stops.filter((e) => toneOf(e) === tone);
            if (!ofTone.length) return null;
            // "Other ends" names nothing when it is the only kind there is.
            const alone = tone === "end" && tones.every((o) => o === tone || !stops.some((e) => toneOf(e) === o));
            return (
              <div key={tone} className="fo-stop-tone" data-tone={tone}>
                {alone ? null : <span className="fo-stop-tonehead"><Octagon aria-hidden strokeWidth={2} />{t(KEY_WORDS[tone])}<span className="lw-num">{ofTone.length}</span></span>}
                <ul className="fo-stops">
                  {stopGroups(ofTone).map(([head, rows]) => head ? (
                    <li key={head} className="fo-stop-group">
                      {(() => {
                        // An end named the lead itself ("Not merged") is the group's own row: the other ways it ends that way.
                        const own = rows.find((e) => e.label === head);
                        return own ? <ul><StopRow end={own} name={head} head showFrom={showFrom} /></ul> : <span className="fo-stop-head">{head}</span>;
                      })()}
                      <ul>{rows.filter((e) => e.label !== head).map((e) => <StopRow key={e.label} end={e} name={sentenceCase(e.label.slice(head.length + 1).trim())} showFrom={showFrom} />)}</ul>
                    </li>
                  ) : rows.map((e) => <StopRow key={e.label} end={e} name={e.label} showFrom={showFrom} />))}
                </ul>
              </div>
            );
          })}
        </section>
      ) : null}

      {outline.rules.length ? (
        <section className="fo-sec">
          <h3 className="fo-h">{t("Rules it holds to")}</h3>
          {groupBy(outline.rules, (r) => r.from).map(([from, rules]) => (
            <div key={from} className="fo-rule-group">
              <span className="fo-rule-from">{from}</span>
              <ul className="fo-rules">{rules.map((r) => <li key={r.text} className="fo-rule">{r.text}</li>)}</ul>
            </div>
          ))}
        </section>
      ) : null}
    </div>
  );
}

function Stage({ stage: s, n, flow, pool, open, onToggle, inner = false, insideSegment = false }: { stage: OutlineStage; n?: number; flow: AppFlow; pool?: ReadonlyArray<AppFlow>; open: string | null; onToggle: (id: string) => void; inner?: boolean; insideSegment?: boolean }) {
  const t = useT();
  const who = WHO[s.who];
  const Icon = who.icon;
  const isOpen = open === s.id;
  // Inside its own parent a step needs no "(in Parent)"; routes elsewhere keep it.
  const shown = inner ? s.label.replace(/ \(in [^()]*\)$/, "") : s.label;
  // A fan-out and a segment of several steps are read through their steps; only a station has words to open.
  const opens = s.kind !== "parallel" && !(s.kind === "segment" && s.inner.length);
  const showRoutes = s.routes.length > 0 && !(inner && insideSegment);
  // A stage's one unconditional way on is said on its title row; route rows are for stages that choose.
  const sole = showRoutes && s.routes.length === 1 && !s.routes[0].when ? s.routes[0] : null;
  const rows = sole ? [] : showRoutes ? s.routes : [];
  const target = (r: OutlineRoute) => {
    const to = r.to === SESSION_WORDS ? t("the builder's session") : r.to;
    return (
      <span className="fo-route-go" data-back={r.back ? "" : undefined}>
        <span className="fo-route-arrow" aria-hidden>→</span>
        {r.back ? <span className="fo-route-back">{t("back to")}</span> : null}
        {r.to === SESSION_WORDS ? <span className="fo-route-to">{to}</span> : (
          <button type="button" className="fo-route-to" onClick={(ev) => jumpTo(ev.currentTarget, r.toId)}>{to}</button>
        )}
      </span>
    );
  };
  return (
    <li className="fo-stage" data-who={s.who} data-inner={inner ? "" : undefined} data-open={isOpen ? "" : undefined} data-flow-stage={s.id}>
      <span className="fo-dot" aria-hidden data-wide={n !== undefined && n > 9 ? "" : undefined}>{n ?? null}</span>
      <div className="fo-body">
        <div className="fo-row">
          {opens ? (
            <button type="button" className="fo-name" aria-expanded={isOpen} onClick={() => onToggle(s.id)}>{shown}</button>
          ) : <span className="fo-name" data-static="">{shown}</span>}
          <span className="fo-who"><Icon aria-hidden strokeWidth={2} />{t(who.word)}</span>
          {/* What sizes and links the stage: on a phone these take a line of their own, the same for every stage. */}
          <span className="fo-meta">
            {s.limits.length && s.who !== "script" ? <span className="fo-limit">{s.limits.join(" · ")}</span> : null}
            {sole ? target(sole) : null}
            {s.from.length ? <span className="fo-from">{t("from {stages}", { stages: s.from.join(" · ") })}</span> : null}
          </span>
        </div>
        {s.does ? <p className="fo-does">{s.does}</p> : null}
        {s.options.some((o) => o.does) ? (
          <ul className="fo-options">
            {s.options.map((o) => <li key={o.name}><b>{o.name}</b>{o.does ? <span>{o.does}</span> : null}</li>)}
          </ul>
        ) : null}
        {s.procedure.length ? (
          <div className="fo-proc-box">
            <span className="fo-label">{t("{count, plural, one {Procedure, # step} other {Procedure, # steps}}", { count: s.procedure.length })}</span>
            <ol className="fo-proc">
              {s.procedure.map((p) => (
                <li key={p.title}>
                  {/* Each step opens in place to its whole text; its first sentence is what shows closed. */}
                  <details>
                    <summary><b>{p.title}</b><span>{p.gist}</span></summary>
                    {p.more ? <div className="fo-proc-more">{p.more.split("\n\n").map((para, i) => <p key={i}>{para}</p>)}</div> : null}
                  </details>
                </li>
              ))}
            </ol>
          </div>
        ) : null}
        {s.helpers.length ? (
          // A subagent is a session the stage may start: one row under the stage's own words.
          <div className="fo-proc-box">
            <span className="fo-label">{t("{count, plural, one {Subagent, # session} other {Subagents, # sessions}}", { count: s.helpers.length })}</span>
            <ul className="fo-helpers">
              {s.helpers.map((h) => <li key={h}><Bot aria-hidden strokeWidth={2} /><span>{h}</span></li>)}
            </ul>
          </div>
        ) : null}
        {s.inner.length ? (
          <ol className="fo-inner">
            {s.inner.map((x) => <Stage key={x.id} stage={x} flow={flow} pool={pool} open={open} onToggle={onToggle} inner insideSegment={insideSegment || s.kind === "segment"} />)}
          </ol>
        ) : null}
        {/* A segment's own routes between its steps are read on its own page; here it is the stage's routes that count. */}
        {rows.length ? (
          <div className="fo-routes-box">
            {s.procedure.length || s.inner.length ? <span className="fo-label">{t("After {stage}", { stage: s.label })}</span> : null}
            <ul className="fo-routes">
              {rows.map((r) => (
                <li key={`${r.when}|${r.to}`}>
                  {/* A way on with no condition, beside others that have one, is what happens when none of them hold. */}
                  <span className="fo-route-when">{r.when || t("otherwise")}</span>
                  {target(r)}
                </li>
              ))}
            </ul>
          </div>
        ) : null}
        {isOpen ? (
          <div className="lw-flow fo-panel">
            <FlowStationPanel flow={flow} pool={pool} pick={{ id: s.id, kind: s.kind }} run={null} onClose={() => onToggle(s.id)} />
          </div>
        ) : null}
      </div>
    </li>
  );
}

const toneOf = (e: OutlineEnd) => (e.machine ? "machine" : e.stop ? "stop" : "end");
const KEY_WORDS = { stop: "Stops the change short", machine: "A check could not run", end: "Other ends" } as const;
const TONE_WORDS = { stop: "Stops the change short", machine: "A check could not run: running again can help", end: "Ends the run" } as const;

function StopRow({ end: e, name, head = false, showFrom }: { end: OutlineEnd; name: string; head?: boolean; showFrom: boolean }) {
  const t = useT();
  const tone = toneOf(e);
  return (
    <li className="fo-stop" data-tone={tone} data-head={head ? "" : undefined} title={t(TONE_WORDS[tone])}>
      <Octagon className="fo-stop-icon" aria-label={t(TONE_WORDS[tone])} strokeWidth={2} />
      <span className="fo-stop-name">{name}{e.when.length ? <span className="fo-stop-why">{e.when.join("; ")}</span> : null}</span>
      <span className="fo-stop-whence">
        {showFrom && e.from.length ? <span className="fo-stop-from">{t("from {stages}", { stages: e.from.join(", ") })}</span> : null}
      </span>
    </li>
  );
}

const sentenceCase = (s: string) => s.charAt(0).toUpperCase() + s.slice(1);

/** Ends that share a lead ("Not merged: …") are said under it once, when three or more do. */
function stopGroups(ends: OutlineEnd[]): Array<[string | null, OutlineEnd[]]> {
  const lead = (e: OutlineEnd) => (e.label.includes(":") ? e.label.split(":")[0].trim() : e.label);
  const counts = new Map<string, number>();
  for (const e of ends) { const l = lead(e); if (l) counts.set(l, (counts.get(l) ?? 0) + 1); }
  const out: Array<[string | null, OutlineEnd[]]> = [];
  for (const e of ends) {
    const l = lead(e);
    if ((counts.get(l) ?? 0) >= 3) {
      const g = out.find(([h]) => h === l);
      if (g) g[1].push(e); else out.push([l, [e]]);
    } else out.push([null, [e]]);
  }
  return out;
}

/** Brings a stage the page shows into view and marks it a moment. */
function jumpTo(root: HTMLElement | null, id: string) {
  // A one-step segment is drawn as its step, whose id carries the segment's (`land__merge`).
  const page = root?.closest("[data-flow-outline]");
  const el = page?.querySelector<HTMLElement>(`[data-flow-stage="${CSS.escape(id)}"]`) ?? page?.querySelector<HTMLElement>(`[data-flow-stage^="${CSS.escape(`${id}__`)}"]`);
  if (!el) return;
  el.scrollIntoView({ block: "center", behavior: "smooth" });
  el.dataset.flash = "";
  window.setTimeout(() => { delete el.dataset.flash; }, 1200);
}

function groupBy<T>(items: ReadonlyArray<T>, key: (x: T) => string): Array<[string, T[]]> {
  const out = new Map<string, T[]>();
  for (const x of items) out.set(key(x), [...(out.get(key(x)) ?? []), x]);
  return [...out];
}
