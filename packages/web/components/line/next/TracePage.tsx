"use client";
// One item's page: the stage it is at, where it is now and what it waits on,
// its lane on the map with it marked, and its journey so far.
import { ShareControl } from "../../ShareControl";
import type { PathModel, Stage } from "../../../lib/line/pathModel";
import { STAGES } from "../../../lib/line/pathModel";
import { PathMap } from "./PathMap";
import { ago, allItems, KIND_WORDS, nodeName, STAGE_WORDS, waitWords } from "./pathView";

export function TracePage({ model, id, onNode }: { model: PathModel; id: string; onNode: (id: string) => void }) {
  const trace = model.traces.find((t) => t.item.id === id);
  const at = allItems(model).find((i) => i.item.id === id);
  const item = trace?.item ?? at?.item;
  if (!item) return <div className="rpl-empty"><b>Nothing called {id}</b></div>;
  const now = model.asOf;
  const stage: Stage | "closed" = trace?.now.stage ?? at?.stage ?? "asked";
  const station = trace?.now.station ?? at?.node ?? null;
  const waiting = trace?.now.waitingOn ?? at?.waitingOn ?? null;
  const why = trace?.now.why;
  // The nodes it passed through, as the map names them; the lanes that hold them are the ones it travelled.
  const visited = new Set((trace?.events ?? []).map((e) => ALIAS[e.station] ?? e.station).filter((id) => model.stations[id] || model.accumulators[id]));
  if (trace?.now.stage === "live") visited.add("live");
  const ids = (e: (typeof model.entrances)[number]) => e.path.map((p) => ("station" in p ? p.station : p.accumulator));
  const travelled = model.entrances.filter((e) => ids(e).some((id) => id !== model.join.land && (visited.has(id) || id === station)));
  const lanes = travelled.length ? travelled : model.entrances.filter((e) => e.id === trace?.entrance);
  const spent = timeByStage(trace?.events ?? [], trace?.now.stage === "live" ? null : now);
  const took = trace && trace.events.length > 1 ? trace.events[trace.events.length - 1].at - trace.events[0].at : null;
  const started = trace?.events[0]?.at ?? at?.since;
  return (
    <div className="fx-trace">
      <header className="fx-trace-head">
        <div>
          <span className="fx-what"><span className="fx-kind" data-kind={item.kind}>{KIND_WORDS[item.kind]}</span><span className="fx-id">{item.id}</span>{item.by ? <span className="fx-by">from {item.by}</span> : null}</span>
          <h3 className="fx-trace-title">{item.title}</h3>
        </div>
        <ShareControl label="change" path={`/flowsnext?item=${item.id}`} />
      </header>
      <ol className="fx-stages" aria-label="Stages">
        {STAGES.map((s, i) => {
          const here = stage === "closed" ? -1 : STAGES.indexOf(stage);
          const state = stage === "closed" ? "closed" : i < here ? "done" : i === here ? "now" : "todo";
          return <li key={s} data-state={state}><i />{STAGE_WORDS[s]}</li>;
        })}
      </ol>
      <section className="fx-now">
        <div className="fx-now-cell"><span>Where</span><b>{stage === "closed" ? "Closed" : station ? nodeName(model, station) : "Live"}</b></div>
        {stage === "live" && !waiting ? (
          <div className="fx-now-cell"><span>Merged</span><b className="fx-mono">{mergedSha(trace?.events ?? []) ?? "—"}</b></div>
        ) : <div className="fx-now-cell" data-who={waiting?.kind === "person" ? "person" : undefined}>
          <span>Waiting on</span>
          <b>{waiting ? waitWords(waiting) : "nothing"}</b>
          {waiting?.kind === "person" ? <span className="fx-now-q">{waiting.what}</span> : null}
          {waiting?.kind === "person" && waiting.card ? <a className="fx-now-act" href={`/decisions?card=${waiting.card}`}>Open card</a> : null}
        </div>}
        <div className="fx-now-cell"><span>{stage === "live" ? "Took" : "Started"}</span><b>{stage === "live" && took ? days(took) : started ? `${ago(started, now)} ago` : "—"}</b></div>
        {why ? <div className="fx-now-why" data-tone={stage === "live" ? "ok" : undefined}>{why}</div> : null}
      </section>
      {spent.length ? (
        <section>
          <div className="pd-sec">Where the time went</div>
          <div className="fx-spent">
            {spent.map((x) => <span key={x.stage} style={{ flexGrow: Math.max(x.ms, 1) }} data-stage={x.stage}><b>{STAGE_WORDS[x.stage]}</b> {days(x.ms)}</span>)}
          </div>
        </section>
      ) : null}
      {lanes.length ? (
        <PathMap model={{ ...model, entrances: lanes }} picked={null} mark={station} visited={visited} onPick={onNode} />
      ) : null}
      {trace?.change ? (
        <section className="fx-change">
          <div className="pd-sec">What it changes</div>
          <div className="fx-facts">
            {trace.change.commit ? <span><b className="fx-id">{trace.change.commit.slice(0, 9)}</b> merged</span> : null}
            {trace.change.files ? <span><b>{trace.change.files}</b> files</span> : null}
            {trace.change.proof ? <a href={trace.change.proof}>Before and after</a> : null}
          </div>
        </section>
      ) : null}
      {trace ? (
        <section>
          <div className="pd-sec">Journey</div>
          <ol className="fx-journey">
            {trace.events.map((e, i) => (
              <li key={i}>
                <span className="fx-j-when">{new Date(e.at).toLocaleString(undefined, { month: "short", day: "numeric", hour: "numeric", minute: "2-digit" })}</span>
                <span className="fx-j-stage">{STAGE_WORDS[e.stage]}</span>
                <span className="fx-j-where">{model.stations[ALIAS[e.station] ?? e.station] || model.accumulators[ALIAS[e.station] ?? e.station] ? nodeName(model, ALIAS[e.station] ?? e.station) : PLACE_WORDS[e.station] ?? e.station}</span>
                <span className="fx-j-note">{e.note}</span>
              </li>
            ))}
          </ol>
        </section>
      ) : null}
    </div>
  );
}

/** Journey station names that the map draws under another id. */
const ALIAS: Record<string, string> = { "onefix-queue": "build-queue" };
/** Journey places that are not on the map, in words. */
const PLACE_WORDS: Record<string, string> = { task: "Task", card: "Decision card", main: "On main", production: "production" };

/** Time spent in each stage: each event lasts until the next (the last one until `until`, when it hasn't finished). */
function timeByStage(events: Array<{ at: number; stage: Stage }>, until: number | null): Array<{ stage: Stage; ms: number }> {
  const out = new Map<Stage, number>();
  events.forEach((e, i) => {
    const end = events[i + 1]?.at ?? until;
    if (end != null) out.set(e.stage, (out.get(e.stage) ?? 0) + Math.max(0, end - e.at));
  });
  return STAGES.filter((s) => out.get(s)).map((s) => ({ stage: s, ms: out.get(s)! }));
}

function days(ms: number): string {
  const h = ms / 3_600_000;
  if (h < 1) return `${Math.max(1, Math.round(h * 60))}m`;
  if (h < 48) return `${Math.round(h)}h`;
  return `${(h / 24).toFixed(1).replace(/\.0$/, "")} days`;
}

/** The merge commit a journey names ("Merged as f0566fa876"). */
function mergedSha(events: Array<{ note: string }>): string | null {
  for (const e of events) { const m = /Merged as ([0-9a-f]{7,40})/.exec(e.note); if (m) return m[1].slice(0, 10); }
  return null;
}
