// What the prototype derives from a PathModel: figures, every item with where it is, words for waits.
import { STAGES } from "../../../lib/line/pathModel";
import type { Accumulator, ItemRef, PathModel, Stage, Station, WaitingOn } from "../../../lib/line/pathModel";

export const STAGE_WORDS: Record<Stage, string> = { asked: "Asked", tested: "Tested", building: "Building", shipping: "Shipping", live: "Live" };
export const KIND_WORDS: Record<ItemRef["kind"], string> = { request: "Request", fix: "Fix", change: "Change", revert: "Revert" };

export function ago(ms: number, now: number): string {
  const d = Math.max(0, now - ms);
  const m = Math.round(d / 60_000);
  if (m < 60) return `${Math.max(1, m)}m`;
  const h = Math.round(m / 60);
  if (h < 48) return `${h}h`;
  return `${Math.round(h / 24)}d`;
}

/** A node that hasn't run for this long reads as quiet. */
export const QUIET_MS = 3 * 24 * 3_600_000;

export function waitWords(w: WaitingOn): string {
  if (w.kind === "person") return w.who;
  if (w.kind === "working") return "Agent working";
  return w.what;
}

export interface ItemAt {
  item: ItemRef;
  where: string; // the node's name
  node: string; // station or accumulator id
  stage: Stage;
  since: number;
  waitingOn: WaitingOn | null;
  session?: string;
}

/** Every item the model knows, where it is now. A traced item that has finished is listed at Live. */
export function allItems(m: PathModel): ItemAt[] {
  const out = new Map<string, ItemAt>();
  for (const s of Object.values(m.stations)) {
    for (const r of s.runs) out.set(r.item.id, { item: r.item, where: s.name, node: s.id, stage: s.stage, since: r.since, waitingOn: r.waitingOn, session: r.session });
  }
  for (const a of Object.values(m.accumulators)) {
    const shared = a.id === m.join.main || a.id === m.join.mergeLine;
    for (const i of a.items) if (!out.has(i.item.id)) out.set(i.item.id, { item: i.item, where: a.name, node: a.id, stage: shared ? "shipping" : "asked", since: i.since, waitingOn: { kind: "rule", what: a.dormant ?? a.rule } });
  }
  for (const t of m.traces) {
    if (out.has(t.item.id)) continue;
    const last = t.events[t.events.length - 1];
    out.set(t.item.id, { item: t.item, where: t.now.station ? nodeName(m, t.now.station) : t.now.stage === "closed" ? "Closed" : "Live", node: t.now.station ?? "", stage: t.now.stage === "closed" ? last?.stage ?? "asked" : t.now.stage, since: last?.at ?? m.asOf, waitingOn: t.now.waitingOn });
  }
  // A request is one row: the task a fix run works it under ("Change request cr-421: …") folds into the
  // request, which takes the run's place, since the run is how far the request has got. (Backend shape:
  // a run should carry its request's id rather than this title match.)
  const rank = (st: Stage) => STAGES.indexOf(st);
  for (const [id, at] of [...out]) {
    const cr = /^Change request (cr-\d+):\s*/.exec(at.item.title);
    if (!cr) continue;
    const req = out.get(cr[1]);
    out.delete(id);
    const title = req?.item.title ?? at.item.title.slice(cr[0].length);
    if (!req || rank(at.stage) >= rank(req.stage)) out.set(cr[1], { ...at, item: { ...at.item, id: cr[1], kind: "request", title, by: req?.item.by ?? at.item.by }, since: req?.since ?? at.since });
  }
  return [...out.values()];
}

export function nodeName(m: PathModel, id: string): string {
  return m.stations[id]?.name ?? m.accumulators[id]?.name ?? id;
}

export function isAccumulator(m: PathModel, id: string): boolean {
  return !!m.accumulators[id];
}

export interface Figure { key: string; value: string; small?: string; label: string; tone?: string; open: Record<string, string | null> }

/** The map's four figures: each opens where it counts. */
export function figures(m: PathModel): Figure[] {
  const stations = Object.values(m.stations);
  const inFlight = stations.reduce((n, s) => n + s.now, 0);
  const onPeople = stations.reduce((n, s) => n + s.onPerson, 0);
  const stalled = stations.reduce((n, s) => n + s.stalled, 0);
  const main = m.accumulators[m.join.main];
  const pile = biggestPile(m);
  return [
    { key: "flight", value: String(inFlight), label: "in flight", open: { tab: "changes" } },
    { key: "people", value: String(onPeople), small: inFlight ? `${Math.round((onPeople / inFlight) * 100)}%` : undefined, label: "waiting on people", tone: onPeople > inFlight / 3 ? "live" : undefined, open: { tab: "capacity" } },
    { key: "main", value: String(main?.count ?? 0), label: "merged, not live yet", open: { node: m.join.main } },
    { key: "stalled", value: String(stalled), label: "stalled a day or more", tone: stalled ? "bad" : undefined, open: { node: pile?.id ?? null } },
  ];
}

export function biggestPile(m: PathModel): { id: string; name: string; count: number } | null {
  const piles: Array<{ id: string; name: string; count: number }> = [
    ...Object.values(m.stations).map((s) => ({ id: s.id, name: s.name, count: s.onPerson + s.stalled })),
    ...Object.values(m.accumulators).filter((a) => a.capacity && a.count >= a.capacity).map((a) => ({ id: a.id, name: a.name, count: a.count })),
  ];
  return piles.sort((a, b) => b.count - a.count)[0] ?? null;
}

export function quiet(node: Station | Accumulator, now: number): boolean {
  const last = "now" in node ? node.lastRanAt : node.lastReleasedAt;
  return last != null && now - last > QUIET_MS;
}

/** Why a target doesn't run what waits on main, in a few words (ct-100368's reasons). */
export const REASON_WORDS = { running: "CI on main running", press: "waits for a press", paused: "paused", failed: "send failed", behind: "behind a running deploy", rolled_back: "rolled back" } as const;
