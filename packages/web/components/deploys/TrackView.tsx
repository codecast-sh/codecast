"use client";
// The Deploys page's Track view (deploys.md DP23): shipping drawn as one rail. Left to right is where a change stands
// (Not sent, Check, Review, Fix, Merge line, main, then every target); height is its state: what is stuck piles up on
// the rail, what moves rides it under its session, what is parked hangs below. A press opens a change beside the rail.
// Like the list, nothing here acts on a change. lib/deploys/track says where each one goes.
import { useLayoutEffect, useMemo, useRef, useState, type ReactNode } from "react";
import Link from "next/link";
import { ChevronRight, X } from "lucide-react";
import type { CodeChangeRow } from "@codecast/shared/contracts/codeChange";
import { entityRoute } from "@codecast/shared/entities";
import { useT } from "../../hooks/useI18n";
import { changeOfPull, useChangesByPull } from "../../hooks/useChangeOfCode";
import { ago, openPrs, prState, trackFor, type OpenPr } from "../../lib/deploys/board";
import type { commitsOnMain, OnItsWay } from "../../lib/deploys/commits";
import { soon, spanWords } from "../../lib/deploys/forecast";
import { marksOf, runHref, runNow, runTitle } from "../../lib/deploys/runNow";
import { pullsWithoutRun, standingRecords } from "../../lib/deploys/shippingChanges";
import type { ChangeStatus } from "../../lib/deploys/status";
import { foldLead, isGoing, splitInternal, targetName, targetNow, type DeployTargetRow, type TeamDeployRow } from "../../lib/deploys/targets";
import { bySession, laneOf, stationOfChange, STATIONS, type Lane, type Station } from "../../lib/deploys/track";
import { EntityIdPill } from "../EntityIdPill";
import { RunBody, RunWords, Who, type RunSetting } from "./RunBody";
import { Stepper } from "./ShipTrack";
import { useOnTheWay, type EveryChangeProps } from "./useOnTheWay";
import "./trackView.css";

type Placed = { x: OnItsWay; at: Station | "both"; lane: Lane };
type Kind = "person" | "failed" | "limit";

/** How much a pile shows before the rest folds into one press. */
const STUCK_SHOWN = 4, ROWS_SHOWN = 5, TRAINS_SHOWN = 7, LINE_SHOWN = 8, CARS_NAMED = 3, UNSENT_SHOWN = 5;
/** A target's line covers this long, up to now. */
const BEAT_MS = 6 * 60 * 60_000;
const RECENT_MS = 24 * 60 * 60_000;

const kindOf = (s: Pick<ChangeStatus, "kind">): Kind => (s.kind === "person" ? "person" : s.kind === "limit" ? "limit" : "failed");
const sinceOf = (x: OnItsWay) => x.status.since ?? x.run.created_at;
const RANK: Record<Kind, number> = { person: 0, failed: 1, limit: 2 };

export function TrackView(p: EveryChangeProps & { prs: ReadonlyArray<OpenPr> | null; prsFailed?: boolean; onTarget: (t: DeployTargetRow) => void }) {
  const t = useT();
  const { now } = p;
  const { main, owed, nextCount, repositories, records, way, stopped, repoOf, askOf, queueOf, ownerOf } = useOnTheWay(p);
  const place = (x: OnItsWay): Placed => ({ x, at: stationOfChange(x.run, x.status, marksOf(x.run, x.status)), lane: laneOf(x.status) });
  const placed = way.map(place), older = stopped.map(place);
  const setting = (x: OnItsWay): RunSetting => ({ ask: askOf(x.run), pulse: p.pulse ?? null, reading: !!p.asking?.pulse, queue: queueOf(x.run), repository: repoOf(x.run), owner: ownerOf(x.run), now });

  // What no run carries: its pull requests by where they stand, then the changes nobody sent.
  const byPull = useChangesByPull(p.targets[0]?.workspace);
  const carriers = [...way, ...stopped].map((x) => x.run);
  const pulls = pullsWithoutRun(repositories.flatMap((repository) => openPrs(p.prs ?? [], { repository, runs: carriers })), (pr) => changeOfPull(byPull, pr.repository, pr.number), carriers);
  const unsent = useMemo(() => standingRecords(p.shipping && (p.prs || p.prsFailed) ? records : [], { repositories, runs: carriers, prs: pulls, now }), [records, p.shipping, p.prs, p.prsFailed, now]); // eslint-disable-line react-hooks/exhaustive-deps -- the rest is worked out from these
  const fresh = unsent.open.filter((c) => now - c.updated_at <= RECENT_MS);
  const quiet = [...unsent.open.filter((c) => now - c.updated_at > RECENT_MS), ...unsent.quiet];
  const pullGroups = [
    { id: "conflicts", tone: "failed", label: t("with conflicts"), of: (w: string) => w === "Merge conflicts" },
    { id: "failing", tone: "failed", label: t("failing CI"), of: (w: string) => w === "CI failing" },
    { id: "review", tone: "person", label: t("in review"), of: (w: string) => w === "Changes requested" || w === "Waiting on review" || w === "CI running" },
    { id: "draft", tone: undefined, label: t("in draft"), of: (w: string) => w === "Draft" },
    { id: "ready", tone: "live", label: t("ready to merge"), of: (w: string) => w === "Ready to merge" },
  ].map((g) => ({ ...g, prs: pulls.filter((pr) => g.of(prState(pr).word)) })).filter((g) => g.prs.length);

  const [open, setOpen] = useState<{ run: string } | { pile: string } | null>(null);
  const [only, setOnly] = useState<Lane | Kind | null>(null);
  const lanes = { stuck: placed.filter((c) => c.lane === "stuck"), moving: placed.filter((c) => c.lane === "moving"), parked: placed.filter((c) => c.lane === "parked"), unknown: placed.filter((c) => c.lane === "unknown") };
  const kinds = (["person", "failed", "limit"] as const).map((k) => ({ k, n: lanes.stuck.filter((c) => kindOf(c.x.status) === k).length })).filter((x) => x.n);
  // A filter whose last change moved on lights everything again.
  const picked = only && (only in lanes ? lanes[only as Lane].length : kinds.some((x) => x.k === only)) ? only : null;
  const dim = (c: Placed) => (picked && picked !== c.lane && !(c.lane === "stuck" && kindOf(c.x.status) === picked) ? "" : undefined);
  const press = (id: Lane | Kind) => ({ "aria-pressed": picked === id, onClick: () => setOnly(picked === id ? null : id), "data-track-filter": id });
  const shownRun = open && "run" in open ? [...way, ...stopped].find((x) => x.run._id === open.run) ?? null : null;
  const show = (x: OnItsWay) => setOpen(open && "run" in open && open.run === x.run._id ? null : { run: x.run._id });
  const rowProps = (c: Placed) => ({ "data-track-run": c.x.run._id, "data-lane": c.lane, "data-kind": c.lane === "stuck" ? kindOf(c.x.status) : undefined, "data-dim": dim(c), "data-on": shownRun === c.x ? "" : undefined });
  const title = (x: OnItsWay) => runTitle(x.run) ?? t("A change");
  const hint = (x: OnItsWay) => [title(x), runNow(x, setting(x)).word, x.live ? t("live in {span}", { span: spanWords(x.live) }) : null].filter(Boolean).join("\n");

  const brick = (c: Placed) => {
    const { word, to, with_, session } = runNow(c.x, setting(c.x));
    return (
      <li key={c.x.run._id} className="trk-brick" {...rowProps(c)}>
        <button type="button" className="trk-brick-title" onClick={() => show(c.x)}>{title(c.x)}</button>
        <span className="trk-brick-why"><RunWords word={word} to={to} /><time>{ago(now, sinceOf(c.x))}</time></span>
        <span className="trk-brick-who"><Who id={ownerOf(c.x.run)} />{with_ ? <EntityIdPill type="session" id={with_} wide /> : session ? <span>{t("Private session")}</span> : null}</span>
      </li>
    );
  };
  const car = (c: Placed, named: boolean) => (
    <button key={c.x.run._id} type="button" className="trk-car" title={hint(c.x)} aria-label={title(c.x)} onClick={() => show(c.x)} {...rowProps(c)}><b>{c.lane === "unknown" ? "?" : ago(now, sinceOf(c.x))}</b>{named ? <span>{title(c.x)}</span> : null}</button>
  );
  const trains = (list: Placed[]) => <Capped className="trk-trains" max={TRAINS_SHOWN} items={bySession(list, (c) => runNow(c.x, setting(c.x)).with_ ?? null).map((g) => (
    <li key={g.session ?? g.items[0].x.run._id} className="trk-train" data-many={g.items.length > CARS_NAMED ? "" : undefined}>
      {g.session ? <EntityIdPill type="session" id={g.session} wide /> : null}
      <div className="trk-cars">{g.items.map((c) => car(c, g.items.length <= CARS_NAMED))}</div>
    </li>
  ))} />;
  const row = (c: Placed) => <li key={c.x.run._id}><button type="button" className="trk-row" title={hint(c.x)} onClick={() => show(c.x)} {...rowProps(c)}><span>{title(c.x)}</span><time>{ago(now, sinceOf(c.x))}</time></button></li>;

  // What is landing now goes first, then the line in its order.
  const line = lanes.moving.filter((c) => c.at === "land").sort((a, b) => (a.x.status.place ?? 0) - (b.x.status.place ?? 0));
  const both = [...lanes.moving, ...lanes.unknown].filter((c) => c.at === "both");
  const NAMES: Record<Station, string> = { check: t("Check"), review: t("Review"), fix: t("Fix"), land: t("Merge line") };
  // A change stuck or parked at both is drawn at the first of the two.
  const inColumn = (c: Placed, s: Station) => c.at === s || (c.at === "both" && s === "check");
  // The team's own plumbing stands on the track as one: the target of it that most needs a look speaks for the rest.
  const { main: ours, internal } = splitInternal(p.targets);
  const [inside, setInside] = useState(false);
  const lead = foldLead(internal, p.deploys);
  const ends = lead ? [...ours, lead] : ours;
  const { box, lines } = useBranches(ends.length, inside);
  // Nothing read is not nothing stuck.
  const reading = !p.shipping;

  return (
    <div className="trk" data-track-view onKeyDown={(e) => { if (e.key === "Escape" && open) { e.stopPropagation(); setOpen(null); } }}>
      <div className="trk-scroll">
        <header className="trk-top">
          <button type="button" className="trk-sum" data-big="" data-lane="stuck" {...press("stuck")}><b>{reading ? "–" : lanes.stuck.length}</b>{t("stuck")}</button>
          {kinds.map(({ k, n }) => <button key={k} type="button" className="trk-kind" data-kind={k} {...press(k)}><b>{n}</b>{k === "person" ? t("waiting for a person") : k === "limit" ? t("at an account limit") : t("failed")}</button>)}
          {(["moving", "parked", "unknown"] as const).map((l) => (lanes[l].length ? <button key={l} type="button" className="trk-sum" data-lane={l} {...press(l)}><b>{lanes[l].length}</b>{l === "moving" ? t("moving") : l === "parked" ? t("on hold") : t("can't tell")}</button> : null))}
        </header>
        {p.shippingError ? <p className="trk-note" role="status">{t("Ship runs can't be read right now")}</p> : null}
        <div className="trk-grid" ref={box}>
          <div className="trk-rail" aria-hidden />
          <section className="trk-stage" data-stage="unsent">
            <h3>{t("Not sent")}</h3>
            <div className="trk-up">
              {p.prsFailed ? <p className="trk-unread" role="status" data-track-prs-failed>{t("Open pull requests can't be read right now")}</p> : null}
              {pullGroups.map((g) => (
                <button key={g.id} type="button" className="trk-pile" data-kind={g.tone} onClick={() => setOpen({ pile: g.id })} data-track-pile={g.id}><span><b>{g.prs.length}</b> {g.prs.length === 1 ? t("PR") : t("PRs")} {g.label}</span><Cells n={g.prs.length} /></button>
              ))}
            </div>
            <div className="trk-on">
              {fresh.slice(0, UNSENT_SHOWN).map((c) => <Unsent key={c._id} change={c} now={now} />)}
              {fresh.length > UNSENT_SHOWN ? <button type="button" className="trk-more" onClick={() => setOpen({ pile: "fresh" })}>{t("{count} more", { count: fresh.length - UNSENT_SHOWN })}</button> : null}
            </div>
            <div className="trk-down">{quiet.length ? <button type="button" className="trk-pile" onClick={() => setOpen({ pile: "quiet" })} data-track-pile="quiet"><span><b>{quiet.length}</b> {t("quiet")}</span><Cells n={quiet.length} /></button> : null}</div>
          </section>
          {both.length ? <div className="trk-both"><h3>{t("Check and review")}</h3>{trains(both)}</div> : null}
          {STATIONS.map((s) => {
            const stuck = lanes.stuck.filter((c) => inColumn(c, s)).sort((a, b) => RANK[kindOf(a.x.status)] - RANK[kindOf(b.x.status)] || sinceOf(b.x) - sinceOf(a.x));
            const past = older.filter((c) => inColumn(c, s) && c.lane !== "parked");
            const parked = [...lanes.parked, ...older.filter((c) => c.lane === "parked")].filter((c) => inColumn(c, s));
            const on = [...lanes.moving, ...lanes.unknown].filter((c) => c.at === s);
            return (
              <section key={s} className="trk-stage" data-stage={s} data-empty={!stuck.length && !past.length && !parked.length && !on.length && !(both.length && s === "check") ? "" : undefined}>
                <h3>{NAMES[s]}</h3>
                <div className="trk-up">
                  {past.length ? <Fold count={past.length} word={t("{count} stopped earlier", { count: past.length })}>{past.map(row)}</Fold> : null}
                  <Capped className="trk-bricks" max={STUCK_SHOWN} items={stuck.map(brick)} />
                </div>
                <div className="trk-on">
                  {s === "land" ? <><Capped className="trk-rows" max={LINE_SHOWN} items={line.map((c) => (
                    <li key={c.x.run._id}><button type="button" className="trk-line" title={hint(c.x)} onClick={() => show(c.x)} {...rowProps(c)}><b>{c.x.status.place ?? "›"}</b><span>{title(c.x)}</span>{c.x.live ? <time>~{soon(now + c.x.live.mid)}</time> : null}</button></li>
                  ))} />{trains(on.filter((c) => c.lane === "unknown"))}</> : trains(on)}
                </div>
                <div className="trk-down"><Capped className="trk-rows" max={ROWS_SHOWN} items={parked.map(row)} /></div>
              </section>
            );
          })}
          <section className="trk-live" data-stage="live">
            <svg aria-hidden>{lines.map((l, i) => <path key={i} d={l} data-going={ends[i] && targetNow(ends[i], p.deploys).open ? "" : undefined} />)}</svg>
            <div className="trk-main"><b>main</b><span>{owed ? t("{count} not live yet", { count: nextCount }) : main.unread.length ? null : t("all live")}</span></div>
            <ul className="trk-targets">
              {ours.map((x) => <li key={x._id}><TargetEnd x={x} main={main} deploys={p.deploys} now={now} onPress={() => p.onTarget(x)} /></li>)}
              {lead ? (
                <li className="trk-internal">
                  <button type="button" className="trk-target" aria-expanded={inside} onClick={() => setInside(!inside)} data-track-internal={internal.length}>
                    <span className="trk-target-top"><b>{t("internal")}</b><ChevronRight aria-hidden /></span>
                    {inside ? null : <TargetStand x={lead} main={main} deploys={p.deploys} named />}
                  </button>
                  {inside ? <ul>{internal.map((x) => <li key={x._id}><TargetEnd x={x} main={main} deploys={p.deploys} now={now} onPress={() => p.onTarget(x)} /></li>)}</ul> : null}
                </li>
              ) : null}
            </ul>
          </section>
        </div>
      </div>
      {open && (shownRun || "pile" in open) ? (
        <aside className="trk-panel" aria-label={t("Details")} data-track-panel>
          <button type="button" className="trk-close" aria-label={t("Close")} onClick={() => setOpen(null)}><X aria-hidden /></button>
          {shownRun ? <RunPanel x={shownRun} {...setting(shownRun)} /> : "pile" in open ? (
            <PilePanel
              pulls={pullGroups.find((g) => g.id === open.pile)?.prs ?? []} changes={open.pile === "fresh" ? fresh : open.pile === "quiet" ? quiet : []}
              title={open.pile === "fresh" ? t("Not sent") : open.pile === "quiet" ? t("Quiet") : `${t("PRs")} ${pullGroups.find((g) => g.id === open.pile)?.label ?? ""}`} now={now}
            />
          ) : null}
        </aside>
      ) : null}
    </div>
  );
}

/** One square to a thing, up to what fits; the count beside it says the rest. */
const Cells = ({ n }: { n: number }) => <span className="trk-cells" aria-hidden>{Array.from({ length: Math.min(n, 48) }, (_, i) => <i key={i} />)}</span>;

function Unsent({ change, now }: { change: CodeChangeRow; now: number }) {
  return <Link className="trk-row" href={entityRoute("change", change.short_id)!} title={change.title} data-track-unsent={change.short_id}><i className="trk-dot" aria-hidden /><span>{change.title}</span><time>{ago(now, change.updated_at)}</time></Link>;
}

/** A pile that shows its first few and folds the rest behind one press. */
function Capped({ items, max, className }: { items: ReactNode[]; max: number; className: string }) {
  const t = useT();
  const [all, setAll] = useState(false);
  if (!items.length) return null;
  const shown = all || items.length <= max + 1 ? items : items.slice(0, max);
  return <>
    <ul className={className}>{shown}</ul>
    {shown.length < items.length ? <button type="button" className="trk-more" onClick={() => setAll(true)}>{t("{count} more", { count: items.length - shown.length })}</button> : null}
  </>;
}

function Fold({ count, word, children }: { count: number; word: string; children: ReactNode }) {
  const [open, setOpen] = useState(false);
  return <><button type="button" className="trk-more" aria-expanded={open} onClick={() => setOpen(!open)} data-track-stopped={count}>{word}</button>{open ? <ul className="trk-rows">{children}</ul> : null}</>;
}

function RunPanel({ x, ...o }: { x: OnItsWay } & RunSetting) {
  const t = useT();
  const { word, to, with_, session, life } = runNow(x, o);
  return (
    <>
      <p className="trk-panel-state" data-lane={laneOf(x.status)} data-kind={laneOf(x.status) === "stuck" ? kindOf(x.status) : undefined}><RunWords word={word} to={to} /><time>{ago(o.now, sinceOf(x))}</time></p>
      <h3><Link href={runHref(x.run)}>{runTitle(x.run) ?? t("A change")}</Link></h3>
      <div className="cln-facts"><Who id={o.owner} />{with_ ? <EntityIdPill type="session" id={with_} wide /> : session ? <span>{t("Private session")}</span> : null}</div>
      {life?.session?.note ? <p className="trk-panel-note">{life.session.note.text}</p> : null}
      <Stepper track={[...trackFor(x.run), { word: "Live", stations: [] }]} steps={[...marksOf(x.run, x.status), "idle"]} />
      <RunBody x={x} {...o} />
    </>
  );
}

function PilePanel({ title, pulls, changes, now }: { title: string; pulls: ReadonlyArray<OpenPr>; changes: ReadonlyArray<CodeChangeRow>; now: number }) {
  return (
    <>
      <h3>{title}</h3>
      <div className="trk-panel-list">
        {pulls.map((pr) => <Link key={`${pr.repository}#${pr.number}`} className="trk-row" href={`/pr/${pr.repository}/${pr.number}`} title={pr.title}><span>{pr.title}</span><time>{ago(now, pr.created_at)}</time></Link>)}
        {changes.map((c) => <Unsent key={c._id} change={c} now={now} />)}
      </div>
    </>
  );
}

type OnTrack = { main: ReturnType<typeof commitsOnMain>; deploys: ReadonlyArray<TeamDeployRow> };

/** A target at the end of its line: its name, what it is, how it stands and its last deploys. */
function TargetEnd({ x, now, onPress, ...on }: OnTrack & { x: DeployTargetRow; now: number; onPress: () => void }) {
  const n = targetNow(x, on.deploys);
  const went = n.live?.live_at ?? null;
  return (
    <button type="button" className="trk-target" onClick={onPress} title={x.about ?? undefined} data-track-target={x.name}>
      <span className="trk-target-top">
        <b>{targetName(x)}</b>
        {went ? <time title={new Date(went).toLocaleString()}>{ago(now, went)}</time> : null}
      </span>
      {x.about ? <span className="trk-about">{x.about}</span> : null}
      <TargetStand x={x} {...on} />
      <span className="trk-beat" aria-hidden>{n.history.filter((d) => d.live_at && now - d.live_at < BEAT_MS).map((d) => <i key={d._id} style={{ left: `${100 - ((now - d.live_at!) / BEAT_MS) * 100}%` }} />)}</span>
    </button>
  );
}

/** How a target stands in a few words; nothing once it is up to date. `named` says which one it is. */
function TargetStand({ x, main, deploys, named }: OnTrack & { x: DeployTargetRow; named?: boolean }) {
  const t = useT();
  const n = targetNow(x, deploys);
  const unread = main.unread.find((u) => u.target === x.name && u.repository === x.repository);
  const eta = main.next.flatMap((c) => (c.repository === x.repository ? c.stops : [])).find((st) => st.target === x.name && st.state === "going")?.eta;
  const name = named ? `${targetName(x)}: ` : "";
  if (n.open) return <em data-tone="going">{name}{isGoing(n.open) ? (eta ? t("going out, live in {span}", { span: spanWords(eta) }) : t("going out")) : t("asked for")}</em>;
  if (n.failed) return <em data-tone="failed">{name}{t("last deploy failed")}</em>;
  if (unread) return <em data-track-unread={x.name}>{name}{unread.reading ? t("reading what waits…") : t("can't read what waits")}</em>;
  return x.queue.commits ? <em>{name}{t("{count} waiting", { count: x.queue.commits })}</em> : null;
}

/** The lines from main to each target, measured off the page: a target's place and the rail's follow what is on them. */
function useBranches(count: number, inside: boolean) {
  const box = useRef<HTMLDivElement>(null);
  const [lines, setLines] = useState<string[]>([]);
  useLayoutEffect(() => {
    const grid = box.current;
    if (!grid) return;
    const draw = () => {
      const live = grid.querySelector<HTMLElement>(".trk-live"), rail = grid.querySelector<HTMLElement>(".trk-rail"), from = grid.querySelector<HTMLElement>(".trk-main");
      if (!live || !rail || !from) return;
      const o = live.getBoundingClientRect(), r = rail.getBoundingClientRect();
      const y = Math.round(r.top + r.height / 2 - o.top), x = Math.round(r.right - o.left);
      live.style.setProperty("--trk-y", `${y}px`);
      const next = !r.height ? [] : [...grid.querySelectorAll<HTMLElement>(".trk-targets > li > .trk-target")].map((el) => {
        const b = el.getBoundingClientRect(), x1 = Math.round(b.left - o.left) + 4, y1 = Math.round(b.top - o.top) + 19, mid = Math.round((x + x1) / 2);
        return `M${x} ${y}C${mid} ${y} ${mid} ${y1} ${x1} ${y1}`;
      });
      setLines((was) => (was.join() === next.join() ? was : next));
    };
    draw();
    const watch = new ResizeObserver(draw);
    watch.observe(grid);
    for (const el of grid.querySelectorAll(".trk-rail, .trk-targets, .trk-target")) watch.observe(el);
    return () => watch.disconnect();
  }, [count, inside]);
  return { box, lines };
}
