"use client";
// One node, opened: what is here and who holds each item (each opens), what
// the node stands for in its flow, and Ask an agent. A tray shows what it
// holds and the rule that lets work out; Live shows each target and why what
// waits is not live.
import { MessageSquarePlus } from "lucide-react";
import Link from "next/link";
import { PipelineDrawer } from "../pipeline/PipelineDrawer";
import type { PathModel, RunRef } from "../../../lib/line/pathModel";
import { ago, KIND_WORDS, STAGE_WORDS, waitWords } from "./pathView";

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
            <dl key={t.name} className="pd-kv">
              <dt>{t.name}</dt><dd><span className="fx-id">{t.liveSha}</span> · live {ago(t.liveAt, now)} ago</dd>
              <dt>Waiting</dt><dd>{t.note}</dd>
            </dl>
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
            <dt>Lets out</dt><dd>{a.rule}</dd>
            {a.next ? <><dt>Next</dt><dd>{a.next}</dd></> : null}
            <dt>Last out</dt><dd>{a.lastReleasedAt ? `${ago(a.lastReleasedAt, now)} ago` : "never"}</dd>
          </dl>
          <div className="pd-sec">Inside · oldest first</div>
          {a.items.length ? [...a.items].sort((x, y) => x.since - y.since).map((i) => (
            <button key={i.item.id} type="button" className="pd-row fx-row" onClick={() => onItem(i.item.id)}>
              <span className="fx-id">{i.item.id}</span>
              <span className="fx-row-title">{i.item.title}</span>
              <span className="fx-row-meta">{i.note ?? ""}</span>
              <span className="fx-row-age">{ago(i.since, now)}</span>
            </button>
          )) : <div className="fx-none">Empty</div>}
          <AskAgent about={`the ${a.name} ${a.capacity ? "queue" : "batch"}`} />
        </div>
      </PipelineDrawer>
    );
  }

  if (!s) return null;
  const groups: Array<{ key: string; label: string; runs: RunRef[] }> = [
    { key: "person", label: "Waiting on people", runs: s.runs.filter((r) => r.waitingOn.kind === "person") },
    { key: "machine", label: "With the machine", runs: s.runs.filter((r) => r.waitingOn.kind !== "person") },
  ];
  return (
    <PipelineDrawer label={s.name} onClose={onClose}>
      <div className="pd-body">
        <span className="pd-crumb">{crumb} · {STAGE_WORDS[s.stage]}</span>
        <h3 className="pd-title">{s.name}</h3>
        <dl className="pd-kv">
          <dt>Here now</dt><dd>{s.now} · {s.onPerson} on people · {s.stalled} stalled</dd>
          <dt>Flow</dt><dd><Link href={`/flowsnext?tab=library&flow=${s.flow}`}>{s.flow}</Link> · {s.steps.join(", ")}</dd>
          <dt>Last ran</dt><dd>{s.lastRanAt ? `${ago(s.lastRanAt, now)} ago` : "never"}</dd>
        </dl>
        {groups.map((g) => g.runs.length ? (
          <div key={g.key}>
            <div className="pd-sec">{g.label} · {g.runs.length}</div>
            {[...g.runs].sort((x, y) => x.since - y.since).map((r) => (
              <button key={r.run} type="button" className="pd-row fx-row" onClick={() => onItem(r.item.id)}>
                <span className="fx-id">{r.item.id}</span>
                <span className="fx-row-title">{r.item.title}</span>
                <span className="fx-row-meta" data-who={r.waitingOn.kind === "person" ? "person" : undefined}>{waitWords(r.waitingOn)}</span>
                <span className="fx-row-age">{ago(r.since, now)}</span>
              </button>
            ))}
          </div>
        ) : null)}
        {s.now > s.runs.length ? <div className="fx-none">and {s.now - s.runs.length} more {KIND_WORDS.fix.toLowerCase()}es and changes</div> : null}
        <AskAgent about={`the ${s.name} step of ${s.flow}`} />
      </div>
    </PipelineDrawer>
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
