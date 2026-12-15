"use client";
// One node, opened: what is here and who holds each item (each opens), what
// the node stands for in its flow, and Ask an agent. A tray shows what it
// holds and the rule that lets work out; Live shows each target and why what
// waits is not live.
import { MessageSquarePlus } from "lucide-react";
import Link from "next/link";
import { PipelineDrawer } from "../pipeline/PipelineDrawer";
import type { PathModel, RunRef, BatchOutcome, Station } from "../../../lib/line/pathModel";
import { ago, KIND_WORDS, REASON_WORDS, STAGE_WORDS, waitWords } from "./pathView";

export function NodeDrawer({ model, id, onClose, onItem }: { model: PathModel; id: string; onClose: () => void; onItem: (id: string) => void }) {
  const now = model.asOf;
  const s = model.stations[id];
  const a = model.accumulators[id];
  const lane = model.entrances.find((e) => e.path.some((p) => ("station" in p ? p.station : p.accumulator) === id));
  const crumb = lane ? lane.title : "Every path";

  if (id.startsWith("src:")) {
    const e = model.entrances.find((x) => `src:${x.id}` === id);
    if (!e?.source) return null;
    return (
      <PipelineDrawer label={e.source.name} onClose={onClose}>
        <div className="pd-body">
          <span className="pd-crumb">{e.title}</span>
          <h3 className="pd-title">{e.source.name}</h3>
          <dl className="pd-kv">
            <dt>Today</dt><dd>{e.source.today} found</dd>
            <dt>Sources</dt><dd>{e.source.sources} · {e.source.silent} silent</dd>
          </dl>
          <Link className="pd-link" href="/flows?view=signals">Every source, and when each last spoke</Link>
          <AskAgent about={`why ${e.source.silent} sources went silent`} />
        </div>
      </PipelineDrawer>
    );
  }

  if (id === "live") {
    return (
      <PipelineDrawer label="Live" onClose={onClose}>
        <div className="pd-body">
          <span className="pd-crumb">Every path</span>
          <h3 className="pd-title">Live</h3>
          {model.targets.map((t) => (
            <div key={t.name} className="fx-run">
              <a className="fx-target" href={`/deploys?target=${t.name}`}>
                <i className="pv-led" data-tone={t.state === "failed" ? "failed" : t.state === "live" ? "current" : "waiting"} />
                <b>{t.name}</b>
                <span>{t.waiting ?? 0} waiting</span>
                <span data-reason={t.reason}>{t.reason ? REASON_WORDS[t.reason] : ""}</span>
              </a>
              <span className="fx-run-meta"><span className="fx-id">{t.liveSha}</span><span>live since {ago(t.liveAt, now)} ago</span></span>
              <span className="fx-run-q">{t.note}</span>
            </div>
          ))}
        </div>
      </PipelineDrawer>
    );
  }

  if (a) {
    return (
      <PipelineDrawer label={a.name} onClose={onClose}>
        <div className="pd-body">
          <span className="pd-crumb">{crumb} · {a.holds === "commits" ? "waits for a release" : a.capacity ? "queue" : "batch"}</span>
          <h3 className="pd-title">{a.name}</h3>
          {a.dormant ? <div className="pd-note">{a.dormant}</div> : null}
          <dl className="pd-kv">
            <dt>Holds</dt><dd>{a.count}{a.capacity ? ` of ${a.capacity}` : ""} {a.holds}</dd>
            <dt>Lets out</dt><dd>{a.detail ?? a.rule}</dd>
            {a.next ? <><dt>Next</dt><dd>{a.next}</dd></> : null}
            <dt>Last out</dt><dd>{a.lastReleasedAt ? `${ago(a.lastReleasedAt, now)} ago` : "never"}</dd>
          </dl>
          {a.id === model.join.main ? (
            <>
              <div className="pd-sec">Why it isn't live</div>
              {model.targets.map((t) => (
                <a key={t.name} className="fx-target" href={`/deploys?target=${t.name}`} title={t.note}>
                  <i className="pv-led" data-tone={t.state === "failed" ? "failed" : t.state === "live" ? "current" : "waiting"} />
                  <b>{t.name}</b>
                  <span>{t.waiting ?? 0} waiting</span>
                  <span data-reason={t.reason}>{t.reason ? REASON_WORDS[t.reason] : ""}</span>
                </a>
              ))}
            </>
          ) : null}
          <div className="pd-sec">Inside · oldest first</div>
          {a.items.length ? [...a.items].sort((x, y) => x.since - y.since).map((i) => (
            <div key={i.item.id} className="fx-run">
              <button type="button" className="fx-run-title" onClick={() => onItem(i.item.id)}>{i.item.title}</button>
              <span className="fx-run-meta">
                <span className="fx-id">{i.item.id}</span>
                {i.note ? <span>{i.note}</span> : null}
                <span data-old={now - i.since > 48 * 3_600_000 || undefined}>{ago(i.since, now)}</span>
              </span>
            </div>
          )) : <div className="fx-none">Empty</div>}
          {a.count > a.items.length && a.items.length ? <div className="fx-none">{a.count - a.items.length} more not shown</div> : null}
          <AskAgent about={`the ${a.name} ${a.capacity ? "queue" : "batch"}`} />
        </div>
      </PipelineDrawer>
    );
  }

  if (!s) return null;
  const people = new Map<string, RunRef[]>();
  for (const r of s.runs) if (r.waitingOn.kind === "person") people.set(r.waitingOn.who, [...(people.get(r.waitingOn.who) ?? []), r]);
  const byPerson = [...people.entries()].sort((x, y) => y[1].length - x[1].length);
  const machine = s.runs.filter((r) => r.waitingOn.kind !== "person");
  const shown = s.runs.length;
  return (
    <PipelineDrawer label={s.name} onClose={onClose}>
      <div className="pd-body">
        <span className="pd-crumb">{crumb} · {STAGE_WORDS[s.stage]}</span>
        <h3 className="pd-title">{s.name}</h3>
        <div className="fx-facts">
          <span><b>{s.now}</b> here</span>
          {s.onPerson ? <span data-who="person"><b>{s.onPerson}</b> on people</span> : null}
          {s.stalled ? <span data-who="stalled"><b>{s.stalled}</b> stalled</span> : null}
          <span>ran {s.lastRanAt ? `${ago(s.lastRanAt, now)} ago` : "never"}</span>
        </div>
        {byPerson.map(([who, runs]) => (
          <div key={who}>
            <div className="pd-sec">Waiting on {who} · {runs.length}</div>
            {[...runs].sort((x, y) => x.since - y.since).map((r) => <RunRow key={r.run} r={r} now={now} onItem={onItem} />)}
          </div>
        ))}
        {machine.length ? (
          <div>
            <div className="pd-sec">With the machine · {machine.length}</div>
            {[...machine].sort((x, y) => x.since - y.since).map((r) => <RunRow key={r.run} r={r} now={now} onItem={onItem} />)}
          </div>
        ) : null}
        {s.now > shown ? <div className="fx-none">{s.now - shown} more not shown</div> : null}
        {s.now && s.carries?.items?.length ? <BatchItems carries={s.carries} onItem={onItem} /> : null}
        <div className="fx-drawer-foot">
          <Link className="fx-ask" href={`/flowsnext?tab=library&flow=${s.flow}`}>Open {s.flow}</Link>
          <AskAgent about={`the ${s.name} step of ${s.flow}`} />
        </div>
      </div>
    </PipelineDrawer>
  );
}

/** One item at a node: its title whole, what it waits on and for how long; a card opens where the person answers it. */
function RunRow({ r, now, onItem }: { r: RunRef; now: number; onItem: (id: string) => void }) {
  const card = r.waitingOn.kind === "person" ? r.waitingOn.card : undefined;
  return (
    <div className="fx-run">
      <button type="button" className="fx-run-title" onClick={() => onItem(r.item.id)}>{r.item.title}</button>
      {r.waitingOn.kind === "person" ? <span className="fx-run-q">{r.waitingOn.what}</span> : null}
      <span className="fx-run-meta">
        <span className="fx-id">{r.item.id}</span>
        {r.waitingOn.kind !== "person" ? <span>{waitWords(r.waitingOn)}</span> : null}
        <span data-old={now - r.since > 48 * 3_600_000 || undefined}>{ago(r.since, now)}</span>
        {card ? <a className="fx-run-act" href={`/decisions?card=${card}`}>Open card</a> : r.session ? <a className="fx-run-act" href={`/conversation/${r.session}`}>Open session</a> : null}
      </span>
    </div>
  );
}

/** Opens a new session's composer with this node attached; nothing starts until the person sends. */
function AskAgent({ about }: { about: string }) {
  return (
    <button type="button" className="fx-ask" title={`New session about ${about}`}>
      <MessageSquarePlus aria-hidden />
      Ask an agent
    </button>
  );
}

const OUTCOME_WORDS: Record<BatchOutcome, string> = { edited: "Prompt edited", covered: "Already covered", built: "Code built", rolled: "Rolled to next week" };

/** What one batch carries, grouped by what it did with each request so far. */
function BatchItems({ carries, onItem }: { carries: NonNullable<Station["carries"]>; onItem: (id: string) => void }) {
  const items = carries.items ?? [];
  const groups: Array<[BatchOutcome | "open", typeof items]> = (["edited", "built", "covered", "rolled", "open"] as const)
    .map((o) => [o, items.filter((i) => (i.outcome ?? "open") === o)] as [BatchOutcome | "open", typeof items])
    .filter(([, xs]) => xs.length);
  return (
    <div>
      <div className="pd-sec">In this batch · {carries.count} {carries.noun}</div>
      <div className="fx-outcomes">
        {groups.map(([o, xs]) => <span key={o} data-outcome={o}><b>{xs.length}</b> {o === "open" ? "not reached yet" : OUTCOME_WORDS[o].toLowerCase()}</span>)}
      </div>
      {groups.map(([o, xs]) => (
        <div key={o}>
          <div className="fx-sub fx-outcome-h">{o === "open" ? "Not reached yet" : OUTCOME_WORDS[o]}</div>
          {xs.map((i) => (
            <div key={i.item.id} className="fx-run">
              <button type="button" className="fx-run-title" onClick={() => onItem(i.item.id)}>{i.item.title}</button>
              <span className="fx-run-meta"><span className="fx-id">{i.item.id}</span>{i.item.by ? <span>{i.item.by}</span> : null}</span>
            </div>
          ))}
        </div>
      ))}
      {carries.count > items.length ? <div className="fx-none">{carries.count - items.length} more not shown</div> : null}
    </div>
  );
}
