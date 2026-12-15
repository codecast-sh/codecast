"use client";
// Capacity: is the machine or are people the limit? Right now, per flow, the
// slots in use and what queues for them beside what waits on people; then 30
// days of each flow (in, out, where it was lost, where the time went, cost);
// then the cards people hold, by the step that asks them and by person.
import { useState } from "react";
import type { FlowYield, PathModel } from "../../../lib/line/pathModel";
import { STAGES } from "../../../lib/line/pathModel";
import { ago, nodeName, STAGE_WORDS } from "./pathView";

const DAY = 86_400_000;
const money = (n: number) => (n >= 1000 ? `$${(n / 1000).toFixed(n >= 10_000 ? 0 : 1)}k` : `$${Math.round(n)}`);
const pct = (a: number, b: number) => (b ? `${((a / b) * 100).toFixed(a / b < 0.1 ? 1 : 0)}%` : "—");
const dur = (h: number) => (h < 1 ? `${Math.max(1, Math.round(h * 60))}m` : h < 48 ? `${Math.round(h)}h` : `${Math.round(h / 24)}d`);

export function CapacityView({ model, onItem }: { model: PathModel; onItem: (id: string) => void }) {
  const now = model.asOf;
  const lanes = new Set(model.entrances.map((e) => e.flow));
  const big = model.yields.filter((y) => lanes.has(y.flow) && y.started > 0);
  const small = model.yields.filter((y) => !big.includes(y));
  const land = model.stations[model.join.land];
  const line = model.join.mergeLine ? model.accumulators[model.join.mergeLine] : undefined;
  const landYield = model.yields.find((y) => y.flow === "change");
  return (
    <div className="fx-capacity">
      <div className="pd-sec">Right now</div>
      <table className="fx-table fx-now-table">
        <thead><tr><th>Flow</th><th>Machine</th><th>Queued for it</th><th>On people</th><th className="fx-num">Oldest wait</th></tr></thead>
        <tbody>
          {model.entrances.map((e) => {
            const y = model.yields.find((x) => x.flow === e.flow);
            const ids = e.path.map((p) => ("station" in p ? p.station : p.accumulator)).filter((id) => id !== model.join.land);
            const stations = ids.map((id) => model.stations[id]).filter(Boolean);
            const queues = ids.map((id) => model.accumulators[id]).filter((a) => a?.capacity);
            const queued = queues.reduce((n, a) => n + a.count, 0);
            const onPeople = stations.reduce((n, s) => n + s.onPerson, 0);
            const oldest = Math.min(...stations.flatMap((s) => s.runs.map((r) => r.since)), Infinity);
            const full = y?.slots && y.slots.used >= y.slots.cap;
            return (
              <tr key={e.id}>
                <td><b>{e.title}</b><span className="fx-lib-slug">{e.flow}</span></td>
                <td>{y?.slots ? <Meter used={y.slots.used} cap={y.slots.cap} label={`${y.slots.used} of ${y.slots.cap} slots`} tone={full ? "bad" : undefined} /> : <span className="fx-dim">no limit</span>}</td>
                <td data-tone={queues.some((a) => a.capacity && a.count >= a.capacity) ? "bad" : undefined}>{queued ? `${queued} in ${queues.map((a) => a.name.toLowerCase()).join(", ")}` : <span className="fx-dim">none</span>}</td>
                <td data-who={onPeople ? "person" : undefined}>{onPeople || <span className="fx-dim">0</span>}</td>
                <td className="fx-num" data-tone={oldest < Infinity && now - oldest > 2 * DAY ? "bad" : undefined}>{oldest < Infinity ? ago(oldest, now) : "—"}</td>
              </tr>
            );
          })}
          {land ? (
            <tr>
              <td><b>Every path</b><span className="fx-lib-slug">land</span></td>
              <td>{landYield?.slots ? <Meter used={landYield.slots.used} cap={landYield.slots.cap} label={`merges ${landYield.slots.cap} at a time`} tone={line && line.count > 10 ? "bad" : undefined} /> : null}</td>
              <td data-tone={line && line.count > 10 ? "bad" : undefined}>{line ? `${line.count} in merge line` : "none"}</td>
              <td data-who={land.onPerson ? "person" : undefined}>{land.onPerson}</td>
              <td className="fx-num">{land.runs.length ? ago(Math.min(...land.runs.map((r) => r.since)), now) : line?.items.length ? ago(Math.min(...line.items.map((i) => i.since)), now) : "—"}</td>
            </tr>
          ) : null}
        </tbody>
      </table>

      <div className="pd-sec">Last 30 days</div>
      <div className="fx-yields">
        {big.map((y) => <YieldCard key={y.flow} y={y} />)}
      </div>
      {small.length ? (
        <div className="fx-also">
          {small.map((y) => <span key={y.flow}><b>{y.flow}</b> {y.started.toLocaleString()} {y.started === 1 ? "run" : "runs"}{y.merged ? ` · ${y.merged} merged` : ""}</span>)}
        </div>
      ) : null}

      <PeopleWaits model={model} onItem={onItem} />
    </div>
  );
}

function Meter({ used, cap, label, tone }: { used: number; cap: number; label: string; tone?: string }) {
  return (
    <span className="fx-meter" data-tone={tone}>
      <span className="fx-fill"><i style={{ width: `${Math.min(1, used / Math.max(1, cap)) * 100}%` }} /></span>
      <span>{label}</span>
    </span>
  );
}

function YieldCard({ y }: { y: FlowYield }) {
  const lost = [...y.lost].sort((a, b) => b.count - a.count);
  const lostTotal = lost.reduce((n, l) => n + l.count, 0);
  const top = lost.slice(0, 5);
  const rest = lost.slice(5).reduce((n, l) => n + l.count, 0);
  const hours = STAGES.map((s) => ({ s, h: y.hoursByStage[s] ?? 0 })).filter((x) => x.h > 0);
  const totalH = hours.reduce((n, x) => n + x.h, 0) || 1;
  return (
    <section className="fx-yield">
      <header><b>{y.flow}</b></header>
      <div className="fx-funnel">
        <div><span className="fx-big">{y.started.toLocaleString()}</span><span>started</span></div>
        <div><span className="fx-big">{y.merged.toLocaleString()}</span><span>merged · {pct(y.merged, y.started)}</span></div>
        <div><span className="fx-big">{y.live.toLocaleString()}</span><span>live</span></div>
        <div>{y.dollars ? <><span className="fx-big">{money(y.dollars / Math.max(1, y.merged))}</span><span>per merged · {money(y.dollars)}</span></> : <><span className="fx-big fx-dim">—</span><span>cost not recorded</span></>}</div>
      </div>
      {lostTotal ? (
        <div className="fx-losses">
          <div className="fx-sub">Lost · {lostTotal.toLocaleString()}</div>
          {top.map((l) => (
            <div key={l.reason} className="fx-loss">
              <span className="fx-loss-bar"><i style={{ width: `${(l.count / top[0].count) * 100}%` }} /></span>
              <b>{l.count.toLocaleString()}</b>
              <span>{l.reason}</span>
            </div>
          ))}
          {rest ? <div className="fx-loss fx-dim"><span className="fx-loss-bar" /><b>{rest.toLocaleString()}</b><span>other reasons</span></div> : null}
        </div>
      ) : null}
      <div className="fx-sparks">
        <figure><figcaption>Waiting · peak {Math.max(0, ...y.queueDaily)}</figcaption><Spark values={y.queueDaily} /></figure>
        <figure><figcaption>Merged a day · peak {Math.max(0, ...y.mergedDaily)}</figcaption><Spark values={y.mergedDaily} /></figure>
      </div>
      {hours.length ? (
        <div>
          <div className="fx-sub">Median time in each stage</div>
          <div className="fx-time">
            {hours.map((x) => <span key={x.s} style={{ flexGrow: Math.max(x.h / totalH, 0.12) }} data-stage={x.s}><b>{STAGE_WORDS[x.s]}</b> {dur(x.h)}</span>)}
          </div>
        </div>
      ) : null}
    </section>
  );
}

function Spark({ values }: { values: number[] }) {
  const w = 180, h = 32, max = Math.max(1, ...values);
  const pts = values.map((v, i) => `${(i / Math.max(1, values.length - 1)) * w},${h - (v / max) * (h - 2) - 1}`).join(" ");
  return (
    <svg viewBox={`0 0 ${w} ${h}`} className="fx-spark" preserveAspectRatio="none" aria-hidden>
      <polyline points={pts} fill="none" stroke="currentColor" strokeWidth="1.5" vectorEffect="non-scaling-stroke" />
    </svg>
  );
}

/** The cards people hold: which steps leave them waiting longest, then each person's, oldest first. */
function PeopleWaits({ model, onItem }: { model: PathModel; onItem: (id: string) => void }) {
  const now = model.asOf;
  const [open, setOpen] = useState<string | null>(null);
  const cards = model.people.flatMap((p) => p.cards.map((c) => ({ ...c, who: p.who })));
  const byStep = new Map<string, number[]>();
  for (const c of cards) byStep.set(c.station, [...(byStep.get(c.station) ?? []), now - c.since]);
  const steps = [...byStep.entries()].map(([station, ages]) => {
    const sorted = [...ages].sort((a, b) => a - b);
    return { station, count: ages.length, median: sorted[Math.floor(sorted.length / 2)], oldest: sorted[sorted.length - 1] };
  }).sort((a, b) => b.median - a.median);
  const people = model.people.map((p) => ({ ...p, cards: [...p.cards].sort((a, b) => a.since - b.since) })).sort((a, b) => b.cards.length - a.cards.length);
  return (
    <>
      <div className="pd-sec">Waiting on people · {cards.length}</div>
      <table className="fx-table fx-steps-table">
        <thead><tr><th>Asked at</th><th className="fx-num">Cards</th><th className="fx-num">Median wait</th><th className="fx-num">Oldest</th></tr></thead>
        <tbody>
          {steps.map((s) => (
            <tr key={s.station}>
              <td>{nodeName(model, s.station)}</td>
              <td className="fx-num">{s.count}</td>
              <td className="fx-num" data-tone={s.median > 2 * DAY ? "bad" : undefined}>{dur(s.median / 3_600_000)}</td>
              <td className="fx-num">{dur(s.oldest / 3_600_000)}</td>
            </tr>
          ))}
        </tbody>
      </table>
      <div className="fx-people">
        {people.map((p) => {
          const all = open === p.who;
          return (
            <section key={p.who} className="fx-person">
              <header><b>{p.who}</b><span>{p.cards.length} waiting · oldest {ago(p.cards[0]?.since ?? now, now)}</span></header>
              {(all ? p.cards : p.cards.slice(0, 5)).map((c) => (
                <div key={c.id} className="fx-run">
                  <button type="button" className="fx-run-title" onClick={() => onItem(c.id)}>{c.title}</button>
                  <span className="fx-run-meta">
                    <span>{nodeName(model, c.station)}</span>
                    <span data-old={now - c.since > 2 * DAY || undefined}>{ago(c.since, now)}</span>
                    <a className="fx-run-act" href={`/decisions?card=${c.id}`}>Open card</a>
                  </span>
                </div>
              ))}
              {p.cards.length > 5 ? <button type="button" className="pd-link" onClick={() => setOpen(all ? null : p.who)}>{all ? "Show fewer" : `All ${p.cards.length}`}</button> : null}
            </section>
          );
        })}
      </div>
    </>
  );
}
