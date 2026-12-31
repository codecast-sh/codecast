"use client";
// The Deploys page as it opens (deploys.md DP22): one list of the team's changes, read down toward live. On the way
// (Ship runs not on main), Next deploy (on main, not live everywhere yet), Live. Each row has when, what it is, whose
// and which session's, its steps, and where it stands. A press on a row opens what is in it. Nothing here acts on a
// change: it moves by itself. lib/deploys/commits and forecast derive it all; an opened row alone reads more.
import { useId, useState, type MouseEvent, type ReactNode } from "react";
import Link from "next/link";
import { ChevronRight } from "lucide-react";
import { useRepoObject } from "../../hooks/useRepoObject";
import { useT } from "../../hooks/useI18n";
import { useWatchEffect } from "../../hooks/useWatchEffect";
import { trackFor, type Step, type StepState } from "../../lib/deploys/board";
import { deploysShown, liveIn, type MainCommit, type OnItsWay, type Stop } from "../../lib/deploys/commits";
import { spanWords } from "../../lib/deploys/forecast";
import { EntityIdPill } from "../EntityIdPill";
import { CommitReach } from "./ChangeFacts";
import { RepoTag } from "./RepoFace";
import { RunBody, RunWords, Who, marksOf, runHref, runNow, runTitle, type RunSetting } from "./RunBody";
import { Stepper } from "./ShipTrack";
import { useOnTheWay, type EveryChangeProps } from "./useOnTheWay";
import "./commitLine.css";

/** Live commits shown at first, and how many more each press brings. */
const LIVE_SHOWN = 25;
const LIVE_STEP = 50;
/** How many places of a merge line are listed before the rest folds. */
const LINE_SHOWN = 10;

export const clock = (at: number) => new Date(at).toLocaleTimeString(undefined, { hour: "numeric", minute: "2-digit" });
const day = (at: number) => new Date(at).toLocaleDateString(undefined, { month: "short", day: "numeric" });
const sameDay = (a: number, b: number) => new Date(a).toDateString() === new Date(b).toDateString();
/** A time still ahead, to the nearest five minutes. */
export const soon = (at: number) => clock(Math.ceil(at / 300_000) * 300_000);

export function CommitLine(p: EveryChangeProps) {
  const t = useT();
  const { now } = p;
  const { main, owed, nextCount, way, stopped, tagIn, paused, nextAt, repoOf, askOf, queueOf, ownerOf } = useOnTheWay(p);
  const [showStopped, setShowStopped] = useState(false);
  const [wholeLine, setWholeLine] = useState(false);
  const [liveShown, setLiveShown] = useState(LIVE_SHOWN);
  const live = main.live.slice(0, liveShown);
  const wanted = deploysShown(live, p.deploys).join(",");
  const onLinesWanted = p.onLinesWanted;
  useWatchEffect(() => { onLinesWanted?.(wanted ? wanted.split(",") : []); }, [wanted, onLinesWanted]);

  const lastLive = main.live.find((c) => !c.unread.length);
  // The far end of a long line folds where it stands, so what needs a look above it and what lands next stay in one view.
  const inLine = way.filter((x) => x.status.kind === "line");
  const far = !wholeLine && inLine.length > LINE_SHOWN + 1 ? inLine.slice(0, -LINE_SHOWN) : [];
  const farAt = far.length ? way.indexOf(far[0]) : 0;
  const soonest = way.findLast((x) => x.live);
  const goTo = (id: string) => (e: MouseEvent<HTMLButtonElement>) => e.currentTarget.closest("[data-commit-line]")?.querySelector(`[data-commit-group="${id}"]`)?.scrollIntoView({ block: "start" });
  const runRow = (x: OnItsWay) => <RunRow key={x.run._id} x={x} tagIn={tagIn} ask={askOf(x.run)} pulse={p.pulse ?? null} reading={!!p.asking?.pulse} queue={queueOf(x.run)} repository={repoOf(x.run)} owner={ownerOf(x.run)} now={now} />;
  return (
    <section className="cln" data-commit-line>
      <nav className="cln-glance" data-commit-glance>
        <button type="button" onClick={goTo("way")}><b>{p.shipping ? way.length : "–"}</b> {t("On the way")}{soonest?.live ? <span>{t("first live in {span}", { span: spanWords(soonest.live) })}</span> : null}</button>
        <button type="button" onClick={goTo("next")}><b>{nextCount}</b> {t("Next deploy")}{paused ? <span className="cln-paused">{t("Paused by {name}", { name: paused.by })}</span> : nextAt != null ? <span>{t("live about {time}", { time: soon(now + nextAt) })}</span> : null}</button>
        {lastLive ? <button type="button" onClick={goTo("live")}>{t("Live")}<span>{sameDay(lastLive.at, now) ? clock(lastLive.at) : `${day(lastLive.at)}, ${clock(lastLive.at)}`}</span></button> : null}
      </nav>
      <Group id="way" word={t("On the way")} count={p.shipping ? way.length : null}>
        {way.slice(0, farAt).map(runRow)}
        {far.length ? <li><button type="button" className="cln-fold" onClick={() => setWholeLine(true)} data-commit-line-more={far.length}><ChevronRight aria-hidden />{t("{count} further back in the merge line", { count: far.length })}</button></li> : null}
        {way.slice(farAt + far.length).map(runRow)}
        {p.shippingError ? <li className="cln-none" role="status">{t("Ship runs can't be read right now")}</li> : !p.shipping ? <li className="cln-none">{t("Reading what is shipping…")}</li> : !way.length ? <li className="cln-none">{t("Nothing on the way")}</li> : null}
      </Group>
      {stopped.length ? (
        <div className="cln-group" data-commit-group="stopped">
          <button type="button" className="cln-fold" aria-expanded={showStopped} onClick={() => setShowStopped(!showStopped)} data-commit-stopped={stopped.length}><ChevronRight aria-hidden />{t("{count} stopped", { count: stopped.length })}</button>
          {showStopped ? <ul>{stopped.map(runRow)}</ul> : null}
        </div>
      ) : null}
      <Group id="next" word={t("Next deploy")} count={nextCount}
        end={paused ? <span className="cln-paused" title={paused.reason}>{t("Paused by {name}", { name: paused.by })}</span> : nextAt != null ? <span>{t("live about {time}", { time: soon(now + nextAt) })}</span> : null}>
        {main.next.map((c) => <CommitRow key={c.key} c={c} tagIn={tagIn} now={now} when={null} />)}
        {main.unlisted ? <li className="cln-none">{t("{count, plural, one {# older commit} other {# older commits}} not listed", { count: main.unlisted })}</li> : null}
        {main.unread.map((u) => (
          <li key={`${u.repository} ${u.target}`} className="cln-none" role="status" data-commit-unread={u.target}>{tagIn ? <RepoTag workspace={tagIn} repository={u.repository} /> : null} {u.reading ? t("Reading what waits for {target}…", { target: u.target }) : t("What waits for {target} can't be read", { target: u.target })}</li>
        ))}
        {!owed && !main.unread.length ? <li className="cln-none">{t("Everything on main is live")}</li> : null}
      </Group>
      <Group id="live" word={t("Live")} count={null}>
        {live.map((c, i) => <CommitRow key={c.key} c={c} tagIn={tagIn} now={now} when={i && clock(live[i - 1].at) === clock(c.at) && sameDay(live[i - 1].at, c.at) ? "" : sameDay(c.at, now) ? clock(c.at) : `${day(c.at)}, ${clock(c.at)}`} />)}
        {main.live.length > live.length ? <li><button type="button" className="cln-fold" onClick={() => setLiveShown(liveShown + LIVE_STEP)} data-commit-more={main.live.length - live.length}><ChevronRight aria-hidden />{t("{count} earlier", { count: main.live.length - live.length })}</button></li> : null}
      </Group>
    </section>
  );
}

function Group({ id, word, count, end, children }: { id: "way" | "next" | "live"; word: string; count: number | string | null; end?: ReactNode; children: ReactNode }) {
  return (
    <div className="cln-group" data-commit-group={id}>
      <h3>{word}{count != null ? <span data-commit-count>{count}</span> : null}{end ? <em>{end}</em> : null}</h3>
      <ul>{children}</ul>
    </div>
  );
}

/** One row: when, its mark on the line, what and whose it is, how far it has got. The row's own ground opens it. */
function Row({ when, tone, title, href, tag, facts, says, steps, words, attrs, children }: {
  when: ReactNode; tone: string; title: string; href: string; tag: ReactNode; facts: ReactNode; says?: ReactNode; steps: ReactNode; words: ReactNode; attrs: Record<string, unknown>; children: () => ReactNode;
}) {
  const t = useT();
  const [open, setOpen] = useState(false);
  const id = useId();
  return (
    <li className="cln-row" data-tone={tone} data-open={open ? "" : undefined} {...attrs}>
      <div className="cln-line" onClick={(e) => { if (!(e.target as Element).closest("a, button") && !window.getSelection()?.toString()) setOpen(!open); }}>
        <span className="cln-when">{when}</span>
        <i className="cln-dot" aria-hidden />
        <div className="cln-what">
          <div className="cln-title">{tag}<Link href={href} title={title}>{title}</Link></div>
          <div className="cln-facts">{facts}</div>
          {says}
        </div>
        <div className="cln-state">{steps}<span className="cln-words">{words}</span></div>
        <button type="button" className="cln-open" aria-expanded={open} aria-controls={id} aria-label={t("Details of {title}", { title })} onClick={() => setOpen(!open)} data-commit-open><ChevronRight aria-hidden /></button>
      </div>
      {open ? <div id={id} className="cln-body">{children()}</div> : null}
    </li>
  );
}

const TONE: Record<string, string> = { red: "red", orange: "orange", blue: "blue", yellow: "yellow", green: "green", muted: "idle" };
const LIVE_STEP_MARK: Step = { word: "Live", stations: [] };

function RunRow({ x, tagIn, ...o }: { x: OnItsWay; tagIn: string | null } & RunSetting) {
  const t = useT();
  const { run: r, status } = x;
  const { now } = o;
  const { word, back, to, life, session, with_ } = runNow(x, o);
  const marks = marksOf(r, status);
  // The step sent back shows where it broke, though its session is already at work on it.
  const at = marks.indexOf("active");
  const steps: StepState[] = [...(back && at >= 0 ? marks.map((s, i) => (i === at ? "failed" as const : s)) : marks), "idle"];
  const note = life?.session?.note;
  // A landing's time is known well enough for a clock; anything earlier varies too much for one.
  const when = !x.live ? null : x.main!.landing ? <span title={t("In {span}", { span: spanWords(x.live) })}>~{soon(now + x.live.mid)}</span> : <span title={t("Half of recent changes this far along took this long")}>{spanWords(x.live)}</span>;
  return (
    <Row
      when={when} tone={back ? "red" : TONE[status.state.tone] ?? "idle"} title={runTitle(r) ?? t("A change")} href={runHref(r)}
      tag={tagIn ? <RepoTag workspace={tagIn} repository={o.repository} /> : null}
      facts={<>
        <Who id={o.owner} />
        {with_ ? <EntityIdPill type="session" id={with_} wide /> : session ? <span>{t("Private session")}</span> : null}
        {session?.word ? <span className="cln-life" data-tone={session.tone}>{session.word}</span> : null}
      </>}
      says={note ? <p className="cln-says" title={note.text}>{note.text}</p> : null}
      steps={<Stepper track={[...trackFor(r), LIVE_STEP_MARK]} steps={steps} />}
      words={<RunWords word={word} to={to} />}
      attrs={{ id: `ship-${r._id}`, "data-commit-run": r._id, "data-change-status": status.kind }}
    >
      {() => <RunBody x={x} {...o} />}
    </Row>
  );
}

const STOP_STEP: Record<Stop["state"], StepState> = { live: "done", going: "active", waiting: "idle", failed: "failed" };

function CommitRow({ c, tagIn, now, when }: { c: MainCommit; tagIn: string | null; now: number; when: string | null }) {
  const t = useT();
  const going = c.stops.filter((s) => s.state === "going"), failed = c.stops.filter((s) => s.state === "failed");
  const eta = liveIn(c);
  const held = c.stops.find((s) => s.held)?.held ?? null;
  const live = c.stops.every((s) => s.state === "live");
  const words = live ? (c.unread.length ? t("Live on {targets}, not known for {unread}", { targets: c.stops.map((s) => s.target).join(", "), unread: c.unread.join(", ") }) : null)
    : failed.length ? t("Deploy to {targets} failed", { targets: failed.map((s) => s.target).join(", ") })
    : held === "paused" ? t("Production is paused") : held === "ci" ? t("CI failed on main") : held === "press" && !going.length ? t("Waits for Deploy")
    : going.length ? t("Going out to {targets}", { targets: going.map((s) => s.target).join(", ") }) : t("Waiting for the next deploy");
  return (
    <Row
      when={when ?? (eta ? <span title={t("In {span}", { span: spanWords(eta) })}>~{soon(now + eta.mid)}</span> : null)}
      tone={live ? (c.unread.length ? "idle" : "green") : failed.length || held === "ci" ? "red" : held === "paused" ? "orange" : going.length ? "yellow" : "next"}
      title={c.subject} href={`/commit/${c.repository}/${c.sha}`} tag={tagIn ? <RepoTag workspace={tagIn} repository={c.repository} /> : null}
      facts={<>
        <Who id={c.session?.user_id ?? null} name={c.author} />
        {c.session ? <EntityIdPill type="session" id={c.session.id} label={c.session.title ?? undefined} wide /> : null}
        <code>{c.sha.slice(0, 7)}</code>
        {c.insertions != null || c.deletions != null ? <span className="cln-lines"><b>+{(c.insertions ?? 0).toLocaleString()}</b> <s>−{(c.deletions ?? 0).toLocaleString()}</s></span> : null}
      </>}
      steps={<Stepper track={c.stops.map((s) => ({ word: s.target, stations: [] }))} steps={c.stops.map((s) => STOP_STEP[s.state])} />}
      words={words}
      attrs={{ "data-commit-row": c.sha.slice(0, 7) }}
    >
      {() => <CommitBody c={c} now={now} />}
    </Row>
  );
}

const FILES_SHOWN = 12;

/** What is in a commit: its message, its tasks and the files it touched, read when the row opens. */
function CommitBody({ c, now }: { c: MainCommit; now: number }) {
  const t = useT();
  const { entity, ready } = useRepoObject("commit", `${c.repository}@${c.sha}`, { repository: c.repository, sha: c.sha });
  const row = entity as { message?: string; files?: Array<{ filename: string; additions?: number; deletions?: number }>; files_changed?: number } | undefined;
  const body = row?.message?.split("\n").slice(1).filter((l) => !/^[A-Z][\w-]+: \S+$/.test(l)).join("\n").trim();
  const files = row?.files ?? [];
  return (
    <>
      {body ? <p className="cln-text">{body}</p> : null}
      {files.length ? (
        <ul className="cln-files" data-commit-files={files.length}>
          {files.slice(0, FILES_SHOWN).map((f) => <li key={f.filename}><code>{f.filename}</code>{f.additions != null || f.deletions != null ? <span className="cln-lines"><b>+{f.additions ?? 0}</b> <s>−{f.deletions ?? 0}</s></span> : null}</li>)}
          {files.length > FILES_SHOWN ? <li><Link href={`/commit/${c.repository}/${c.sha}`}>{t("{count} more files", { count: files.length - FILES_SHOWN })}</Link></li> : null}
        </ul>
      ) : !row && !ready ? <p className="cln-none">{t("Reading the commit…")}</p> : null}
      <div className="cln-refs">
        {c.tasks.map((id) => <EntityIdPill key={id} type="task" id={id} wide />)}
        {c.pr ? <EntityIdPill type="pr" id={`${c.repository}#${c.pr}`} idLabel={`#${c.pr}`} certain compact bare /> : null}
        {[...new Set(c.stops.flatMap((s) => (s.deploy ? [s.deploy] : [])))].map((d) => <EntityIdPill key={d} type="deploy" id={d} compact />)}
      </div>
      <CommitReach repository={c.repository} sha={c.sha} now={now} />
    </>
  );
}
