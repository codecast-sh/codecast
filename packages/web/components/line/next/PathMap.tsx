"use client";
// The map: each way in as a lane, every lane running into one shared row
// (Land → main → release → Live). Stations show who holds their work (agents,
// people, stalled); batches and queues are trays with a fill and the rule that
// empties them. Every node opens its drawer.
import { Fragment } from "react";
import { ArrowRight } from "lucide-react";
import type { Accumulator, Entrance, PathModel, Station, Target } from "../../../lib/line/pathModel";
import { ago, quiet } from "./pathView";

export function MapKey() {
  return (
    <div className="fx-key" aria-label="Key">
      <span><i data-who="agent" />agents working</span>
      <span><i data-who="person" />waiting on people</span>
      <span><i data-who="stalled" />stalled a day or more</span>
      <span><i data-tray />waits for a rule: a queue or a batch</span>
    </div>
  );
}

export function PathMap({ model, picked, onPick, mark = null, visited }: { model: PathModel; picked: string | null; onPick: (id: string) => void; mark?: string | null; visited?: Set<string> }) {
  const now = model.asOf;
  const landAt = (e: Entrance) => e.path.findIndex((p) => "station" in p && p.station === model.join.land);
  const before = (e: Entrance) => (landAt(e) < 0 ? e.path : e.path.slice(0, landAt(e)));
  const after = (e: Entrance) => (landAt(e) < 0 ? [] : e.path.slice(landAt(e) + 1));
  const node = (ref: { accumulator: string } | { station: string }, small = false) => {
    if ("accumulator" in ref) {
      const a = model.accumulators[ref.accumulator];
      return a ? <Tray a={a} now={now} picked={picked === a.id} marked={mark === a.id} visited={visited?.has(a.id)} onPick={onPick} /> : null;
    }
    const s = model.stations[ref.station];
    return s ? <Box s={s} now={now} picked={picked === s.id} marked={mark === s.id} visited={visited?.has(s.id)} onPick={onPick} small={small} /> : null;
  };
  const land = model.stations[model.join.land];
  const main = model.accumulators[model.join.main];
  return (
    <div className="fx-map" data-path-map data-trace={visited ? "" : undefined}>
      <div className="fx-lanes">
        {model.entrances.map((e) => (
          <section key={e.id} className="fx-lane" data-entrance={e.id} aria-label={e.title}>
            <div className="fx-gutter">
              <div className="fx-gutter-title">{e.title}</div>
              <div className="fx-gutter-from">{e.from}</div>
            </div>
            <div className="fx-track">
              {e.source ? <><Source e={e} now={now} picked={picked === `src:${e.id}`} onPick={onPick} /><Arrow /></> : null}
              {before(e).map((ref, i) => (
                <Fragment key={i}>
                  {i ? <Arrow /> : null}
                  {node(ref)}
                </Fragment>
              ))}
              <Arrow />
              <button type="button" className="fx-to-land" onClick={() => onPick(model.join.land)}>Land</button>
              {after(e).length ? (
                <span className="fx-after">
                  <span className="fx-after-label">after Live</span>
                  {after(e).map((ref, i) => <Fragment key={i}>{i ? <Arrow /> : null}{node(ref, true)}</Fragment>)}
                </span>
              ) : null}
            </div>
          </section>
        ))}
      </div>
      <section className="fx-lane fx-join" aria-label="Every path">
        <div className="fx-gutter">
          <div className="fx-gutter-title">Every path</div>
          <div className="fx-gutter-from">to Live</div>
        </div>
        <div className="fx-track">
          {model.join.before.map((id) => model.stations[id]).filter(Boolean).map((s) => (
            <Fragment key={s.id}>
              <Box s={s} now={now} picked={picked === s.id} marked={mark === s.id} visited={visited?.has(s.id)} onPick={onPick} />
              <Arrow />
            </Fragment>
          ))}
          {land ? <Box s={land} now={now} picked={picked === land.id} marked={mark === land.id} visited={visited?.has(land.id)} onPick={onPick} /> : null}
          {model.join.mergeLine && model.accumulators[model.join.mergeLine] ? (
            <>
              <Arrow />
              <Tray a={model.accumulators[model.join.mergeLine]} now={now} picked={picked === model.join.mergeLine} marked={mark === model.join.mergeLine} visited={visited?.has(model.join.mergeLine)} onPick={onPick} />
            </>
          ) : null}
          <Arrow />
          {main ? <Tray a={main} now={now} picked={picked === main.id} marked={mark === main.id} visited={visited?.has(main.id)} onPick={onPick} /> : null}
          {model.join.release.map((id) => model.stations[id]).filter(Boolean).map((s) => (
            <Fragment key={s.id}>
              <Arrow />
              <Box s={s} now={now} picked={picked === s.id} marked={mark === s.id} visited={visited?.has(s.id)} onPick={onPick} small />
            </Fragment>
          ))}
          <Arrow />
          <Live targets={model.targets} now={now} picked={picked === "live"} visited={visited?.has("live")} onPick={onPick} />
        </div>
      </section>
    </div>
  );
}

/** Where a lane's work comes from: how much came in today, and whether every source still speaks. */
function Source({ e, now, picked, onPick }: { e: Entrance; now: number; picked: boolean; onPick: (id: string) => void }) {
  const src = e.source!;
  return (
    <button type="button" className="fx-source" data-picked={picked || undefined} onClick={() => onPick(`src:${e.id}`)}>
      <span className="fx-box-name">{src.name}</span>
      <span className="fx-box-n">{src.today}<small> today</small></span>
      <span className="fx-box-foot">
        {src.silent ? <span data-tone="warn">{src.silent} of {src.sources} silent</span> : <span>{src.sources} sources</span>}
      </span>
    </button>
  );
}

const Arrow = () => <ArrowRight className="fx-arrow" aria-hidden />;

/** A station: name, how many runs are here, and who holds them. */
function Box({ s, now, picked, marked, visited, onPick, small = false }: { s: Station; now: number; picked: boolean; marked: boolean; visited?: boolean; onPick: (id: string) => void; small?: boolean }) {
  const agents = Math.max(0, s.now - s.onPerson - s.stalled);
  const isQuiet = !s.now && quiet(s, now);
  const oldest = s.runs.length ? Math.min(...s.runs.map((r) => r.since)) : null;
  return (
    <button type="button" className="fx-box" data-picked={picked || undefined} data-marked={marked || undefined} data-visited={visited || undefined} data-small={small || undefined} data-empty={!s.now || undefined} data-never={s.lastRanAt == null || undefined} onClick={() => onPick(s.id)}>
      <span className="fx-box-name">{s.name}</span>
      {s.carries && s.now ? <span className="fx-box-n">{s.carries.count}<small> {s.carries.noun}</small></span> : <span className="fx-box-n">{s.now}</span>}
      {s.now ? (
        <span className="fx-split" aria-label={`${agents} with agents, ${s.onPerson} on people, ${s.stalled} stalled`}>
          {agents ? <i data-who="agent" style={{ flexGrow: agents }} /> : null}
          {s.onPerson ? <i data-who="person" style={{ flexGrow: s.onPerson }} /> : null}
          {s.stalled ? <i data-who="stalled" style={{ flexGrow: s.stalled }} /> : null}
        </span>
      ) : <span className="fx-split" data-none />}
      <span className="fx-box-foot">
        {s.onPerson ? <span data-who="person">{s.onPerson} on people</span> : null}
        {oldest != null && now - oldest > 24 * 3_600_000 ? <span data-who="stalled" title={`${s.stalled} stalled a day or more`}>oldest {ago(oldest, now)}</span> : null}
        {isQuiet ? <span data-tone="warn">quiet {ago(s.lastRanAt!, now)}</span> : null}
        {!s.now && !isQuiet && s.lastRanAt ? <span>ran {ago(s.lastRanAt, now)} ago</span> : null}

      </span>
    </button>
  );
}

/** A batch or a queue: what it holds, how full, and what lets work out. */
function Tray({ a, now, picked, marked, visited, onPick }: { a: Accumulator; now: number; picked: boolean; marked: boolean; visited?: boolean; onPick: (id: string) => void }) {
  const full = a.capacity ? a.count >= a.capacity : false;
  const fill = a.capacity ? Math.min(1, a.count / a.capacity) : null;
  return (
    <button type="button" className="fx-tray" data-picked={picked || undefined} data-marked={marked || undefined} data-visited={visited || undefined} data-full={full || undefined} data-dormant={a.dormant ? "" : undefined} onClick={() => onPick(a.id)}>
      <span className="fx-box-name">{a.name}</span>
      <span className="fx-box-n">{a.count}{a.capacity ? <small>/{a.capacity}</small> : null}</span>
      {fill != null ? <span className="fx-fill"><i style={{ width: `${fill * 100}%` }} /></span> : <span className="fx-fill" data-open />}
      <span className="fx-tray-rule">{a.rule}</span>
      {a.dormant ? <span className="fx-tray-dormant">{a.dormant}</span> : a.next ? <span className="fx-tray-next">next {a.next}</span> : a.lastReleasedAt ? <span className="fx-tray-next">let out {ago(a.lastReleasedAt, now)} ago</span> : null}
    </button>
  );
}

function Live({ targets, now, picked, visited, onPick }: { targets: Target[]; now: number; picked: boolean; visited?: boolean; onPick: (id: string) => void }) {
  return (
    <button type="button" className="fx-live" data-picked={picked || undefined} data-visited={visited || undefined} onClick={() => onPick("live")}>
      <span className="fx-box-name">Live</span>
      {targets.map((t) => (
        <span key={t.name} className="fx-live-t">
          <i className="pv-led" data-tone={t.state === "live" ? "current" : t.state === "going" ? "going" : t.state === "failed" ? "failed" : "waiting"} />
          <b>{t.name}</b>
          <span data-state={t.state}>{t.state === "live" ? "live" : t.state === "going" ? "going out" : t.state === "failed" ? "send failed" : "waiting"}</span>
        </span>
      ))}
    </button>
  );
}
