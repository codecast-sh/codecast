"use client";
// Capacity: per flow over 30 days, what went in, what came out, where it was
// lost and what it cost; then who holds the work that waits on people, oldest
// first, each card one press away.
import type { FlowYield, PathModel } from "../../../lib/line/pathModel";
import { STAGES } from "../../../lib/line/pathModel";
import { ago, STAGE_WORDS } from "./pathView";

const money = (n: number) => (n >= 1000 ? `$${(n / 1000).toFixed(n >= 10_000 ? 0 : 1)}k` : `$${Math.round(n)}`);

export function CapacityView({ model, onItem }: { model: PathModel; onItem: (id: string) => void }) {
  const now = model.asOf;
  const people = [...model.people].map((p) => ({ ...p, oldest: Math.min(...p.cards.map((c) => c.since)) })).sort((a, b) => b.cards.length - a.cards.length);
  return (
    <div className="fx-capacity">
      <div className="pd-sec">Last 30 days</div>
      <div className="fx-yields">
        {model.yields.map((y) => <YieldCard key={y.flow} y={y} />)}
        {!model.yields.length ? <div className="fx-none">No runs counted yet</div> : null}
      </div>
      <div className="pd-sec">Waiting on people</div>
      <div className="fx-people">
        {people.map((p) => (
          <section key={p.who} className="fx-person">
            <header><b>{p.who}</b><span>{p.cards.length} waiting · oldest {ago(p.oldest, now)}</span></header>
            {[...p.cards].sort((a, b) => a.since - b.since).slice(0, 6).map((c) => (
              <button key={c.id} type="button" className="pd-row fx-row" onClick={() => onItem(c.id)}>
                <span className="fx-row-title">{c.title}</span>
                <span className="fx-row-meta">{c.flow} · {c.station}</span>
                <span className="fx-row-age" data-old={now - c.since > 48 * 3_600_000 || undefined}>{ago(c.since, now)}</span>
              </button>
            ))}
            {p.cards.length > 6 ? <div className="fx-none">and {p.cards.length - 6} more</div> : null}
          </section>
        ))}
      </div>
    </div>
  );
}

function YieldCard({ y }: { y: FlowYield }) {
  const lost = y.lost.reduce((n, l) => n + l.count, 0);
  const maxQ = Math.max(1, ...y.queueDaily);
  const maxM = Math.max(1, ...y.mergedDaily);
  const hours = STAGES.map((s) => ({ s, h: y.hoursByStage[s] ?? 0 })).filter((x) => x.h > 0);
  const totalH = hours.reduce((n, x) => n + x.h, 0) || 1;
  return (
    <section className="fx-yield">
      <header><b>{y.flow}</b>{y.slots ? <span>{y.slots.used} of {y.slots.cap} slots</span> : null}</header>
      <div className="fx-funnel">
        <div><span className="fx-big">{y.started.toLocaleString()}</span><span>started</span></div>
        <div><span className="fx-big">{y.merged.toLocaleString()}</span><span>merged · {y.started ? `${((y.merged / y.started) * 100).toFixed(y.merged / y.started < 0.1 ? 1 : 0)}%` : "—"}</span></div>
        <div><span className="fx-big">{y.live.toLocaleString()}</span><span>live</span></div>
        <div><span className="fx-big">{y.merged ? money(y.dollars / y.merged) : "—"}</span><span>per merged · {money(y.dollars)}</span></div>
      </div>
      {lost ? (
        <div className="fx-lost">
          {y.lost.map((l) => <span key={l.reason} style={{ flexGrow: l.count }} title={`${l.reason}: ${l.count}`}><b>{l.count.toLocaleString()}</b> {l.reason}</span>)}
        </div>
      ) : null}
      <div className="fx-sparks">
        <figure><figcaption>Queue</figcaption><Spark values={y.queueDaily} max={maxQ} /></figure>
        <figure><figcaption>Merged a day</figcaption><Spark values={y.mergedDaily} max={maxM} /></figure>
      </div>
      {hours.length ? (
        <div className="fx-time">
          {hours.map((x) => <span key={x.s} style={{ flexGrow: x.h / totalH }} data-stage={x.s} title={`${STAGE_WORDS[x.s]}: ${x.h}h median`}>{STAGE_WORDS[x.s]} {x.h < 1 ? `${Math.round(x.h * 60)}m` : `${Math.round(x.h)}h`}</span>)}
        </div>
      ) : null}
    </section>
  );
}

function Spark({ values, max }: { values: number[]; max: number }) {
  const w = 180, h = 32;
  const pts = values.map((v, i) => `${(i / Math.max(1, values.length - 1)) * w},${h - (v / max) * (h - 2) - 1}`).join(" ");
  return (
    <svg viewBox={`0 0 ${w} ${h}`} className="fx-spark" preserveAspectRatio="none" aria-hidden>
      <polyline points={pts} fill="none" stroke="currentColor" strokeWidth="1.5" vectorEffect="non-scaling-stroke" />
    </svg>
  );
}
