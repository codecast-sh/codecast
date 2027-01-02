"use client";
// A change wherever one is named (docs/architecture/changes.md CH3): its
// vehicle and name, the five-stage track, and the now's glyph in its tone. The
// now's word is the hover card's headline, never a label after the name: a
// reference in a sentence reads its state from the track, the glyph and the
// color. A row whose cell is the state (`bare`) keeps the word. The hover
// card is the whole journey. Every surface draws a change through this, so a
// branch, a pull request, a commit and a checkout's pass read alike.
import { memo, useContext, type MouseEventHandler, type ReactNode } from "react";
import Link from "next/link";
import { GitMerge } from "lucide-react";
import { STAGE_GLYPH } from "../../lib/changes/stageGlyph";
import { onlyLanded, type ChangeReference } from "../../lib/changes/reference";
import { MONO_VEHICLE as MONO, VEHICLE_GLYPH } from "../../lib/changes/vehicleGlyph";
import type { ChangeLinks } from "../../lib/changes/rows";
import type { Stand } from "../../lib/changes/stand";
import { HoverCardClose } from "../../lib/hoverCardsOff";
import { useT } from "../../hooks/useI18n";
import { HoverCard } from "../ui/HoverCard";
import { Mark } from "../Mark";
import { buttonVariants } from "../ui/button";
import { useNowWhen } from "../../hooks/useCoarseNow";
import { STAGE_LABEL, STAGE_STANDS, nowElapsed, sentence, vehicleName, type ChangeVehicle, type Lifecycle, type LifecycleStage } from "../../lib/changes/lifecycle";
import "./changes.css";

/** The five bars. */
export const ChangeTrack = memo(function ChangeTrack({ lifecycle }: { lifecycle: Lifecycle }) {
  return (
    <span className="chg-track" aria-hidden>
      {lifecycle.stages.map((s) => (
        <span key={s.id} className="chg-pip" data-state={s.state} data-now={s.id === lifecycle.now.stage ? "" : undefined} />
      ))}
    </span>
  );
});

function where(v: ChangeVehicle): string | null {
  switch (v.kind) {
    case "branch": return v.pr ? `#${v.pr}` : v.worktree ? "worktree" : null;
    case "pr": return v.branch ?? null;
    case "commit": return v.branch ?? null;
    case "pass": return `${v.sessions} sessions · ${v.files} files`;
  }
}

/**
 * The now's state as a glyph in its tone: what a reference says where a row would say a word. Idle has none. `mark`:
 * registered for the icon legend, quiet, since the pill around it opens the change's hover card.
 */
function NowGlyph({ lifecycle, mark = false }: { lifecycle: Lifecycle; mark?: boolean }) {
  const t = useT();
  const Icon = STAGE_GLYPH[lifecycle.now.state];
  const glyph = Icon ? <Icon className="chg-now" aria-hidden strokeWidth={lifecycle.now.state === "failed" ? 3 : 2.5} /> : null;
  return (
    <>
      {glyph && mark ? <Mark id={`change.now.${lifecycle.now.state}`} quiet>{glyph}</Mark> : glyph}
      <span className="sr-only">{t(lifecycle.now.word)}{lifecycle.now.detail ? `, ${lifecycle.now.detail}` : ""}</span>
    </>
  );
}

function Stage({ s, isNow }: { s: LifecycleStage; isNow: boolean }) {
  const t = useT();
  const Icon = STAGE_GLYPH[s.state];
  return (
    <li className="chj-stage" data-state={s.state} data-now={isNow ? "" : undefined} data-stage={s.id}>
      <span className="chj-node" aria-hidden>{Icon ? <Icon strokeWidth={s.state === "failed" ? 3 : 2.5} /> : null}</span>
      <span className="chj-label">{t(s.label)}</span>
      <span className="chj-line">{s.line ?? (s.state === "skipped" ? t(STAGE_STANDS.skipped!) : null)}</span>
    </li>
  );
}

/** The stages it has not reached, on one row: they have nothing to say yet. */
function Ahead({ stages }: { stages: ReadonlyArray<LifecycleStage> }) {
  const t = useT();
  return (
    <li className="chj-stage chj-ahead" data-state="idle">
      <span className="chj-node" aria-hidden />
      <span className="chj-ahead-names">{stages.map((s) => <span key={s.id} className="chj-label" data-state={s.state} data-stage={s.id}>{t(s.label)}</span>)}</span>
    </li>
  );
}

/** The one thing a now offers, the same button whatever its tone: the now's word is what wears the tone. */
export function ChangeAction({ action, onClick }: { action: NonNullable<ChangeLinks["action"]>; /** Beside following the link. */ onClick?: MouseEventHandler }) {
  const className = `chj-action not-prose ${buttonVariants({ variant: "primary", size: "xs" })}`;
  return action.href
    ? <Link className={className} href={action.href} onClick={onClick}>{action.label}</Link>
    : <button type="button" className={className} onClick={action.onClick}>{action.label}</button>;
}

/** A change that ended without landing goes nowhere from here: the stages that say nothing are left out. */
const endedShort = (l: Lifecycle) => l.now.state === "stopped" && !l.now.action;

/** The hover card: the change's journey, its writers and where to go next. */
export function ChangeJourney({ lifecycle, links, writers, at: since = null, head, note, stand, stages: draws = true }: {
  lifecycle: Lifecycle;
  /** What leads the card in place of the vehicle's name: a change with a record leads with its title and id (CH3). */
  head?: ReactNode;
  /** Why it was dropped, in the words of whoever dropped it. */
  note?: string | null;
  /** Why its run waits and what happens next, where a list read them. */
  stand?: Stand;
  /** False: only how it ended is known, and no stage is drawn. */
  stages?: boolean;
  /** The clock the lifecycle was read at, to say how long the now has lasted. */
  at?: number | null;
  links?: ChangeLinks;
  writers?: ReadonlyArray<{ title: string | null; state: string; href?: string | null }>;
}) {
  const v = lifecycle.vehicle;
  const Glyph = VEHICLE_GLYPH[v.kind];
  const now = lifecycle.now;
  // The card never floats over the page a link in it opened.
  const close = useContext(HoverCardClose) ?? undefined;
  const t = useT();
  const drawn = !draws ? [] : endedShort(lifecycle) ? lifecycle.stages.filter((s) => s.line || s.id === now.stage) : lifecycle.stages;
  const ahead = drawn.filter((s) => s.state === "idle" && !s.line && s.id !== now.stage);
  const rows = drawn.filter((s) => !ahead.includes(s));
  return (
    <div className="chj" data-tone={now.tone} data-change-journey>
      {head ?? (
        <div className="chj-head">
          <Glyph className="chg-glyph" aria-hidden />
          <span className="chj-name" data-sans={MONO[v.kind] ? undefined : ""}>{vehicleName(v)}</span>
          {where(v) ? <span className="chj-where">{where(v)}</span> : null}
        </div>
      )}
      <div className="chj-now">
        <span className="chj-now-word">{sentence(t(now.word))}</span>
        {now.detail ? <span className="chj-now-detail">{now.detail}</span> : null}
        {draws ? <span className="chj-now-stage">{t(STAGE_LABEL[now.stage])}</span> : null}
        <NowTime lifecycle={lifecycle} at={since} className="chj-now-since" prefix={`${t("for")} `} />
      </div>
      {note ? <p className="chj-note">{note}</p> : null}
      {stand ? <p className="chj-note" data-change-next>{stand.why ? <span>{stand.why}</span> : null}<span>{stand.next}</span></p> : null}
      {drawn.length ? (
        <ol className="chj-stages" aria-label={t("Stages")}>
          {rows.map((s) => <Stage key={s.id} s={s} isNow={s.id === now.stage} />)}
          {ahead.length ? <Ahead stages={ahead} /> : null}
        </ol>
      ) : null}
      {links?.action ? <ChangeAction action={links.action} onClick={close} /> : null}
      {writers?.length || links?.pr || links?.run || links?.deploys?.length ? (
        <div className="chj-foot">
          {writers?.length ? (
            <span className="chj-writers">
              {writers.slice(0, 4).map((w, i) => (
                <span key={i} className="chj-writer" data-state={w.state}><i aria-hidden />{w.href ? <Link href={w.href} onClick={close}>{w.title ?? t("a session")}</Link> : w.title ?? t("a session")}</span>
              ))}
              {writers.length > 4 ? <span>+{writers.length - 4}</span> : null}
            </span>
          ) : null}
          {links?.pr ? <Link href={links.pr.href} onClick={close}>{links.pr.label}</Link> : null}
          {links?.run ? <Link href={links.run.href} onClick={close}>{links.run.label}</Link> : null}
          {links?.deploys?.map((d) => <Link key={d.label} href={d.href} onClick={close}>{d.label}</Link>)}
        </div>
      ) : null}
    </div>
  );
}

/** The now's elapsed time, ticking while it moves; frozen at `at` when given (a preview, a test). */
function NowTime({ lifecycle, at, className, prefix = "" }: { lifecycle: Lifecycle; at: number | null; className: string; prefix?: string }) {
  if (at != null) {
    const t = nowElapsed(lifecycle.now, at);
    return t ? <span className={className}>{prefix}{t}</span> : null;
  }
  return <TickingTime lifecycle={lifecycle} className={className} prefix={prefix} />;
}

function TickingTime({ lifecycle, className, prefix }: { lifecycle: Lifecycle; className: string; prefix: string }) {
  const now = useNowWhen((t) => nowElapsed(lifecycle.now, t) ?? "", 15_000);
  const t = nowElapsed(lifecycle.now, now);
  return t ? <span className={className}>{prefix}{t}</span> : null;
}

/**
 * The chip. `label` replaces the vehicle's name (the inline code that named it, say). With `links.href` it is a link;
 * with `hover` false it draws no card (a row whose page already shows the journey).
 */
export const ChangeChip = memo(function ChangeChip({ lifecycle, label, links, writers, at = null, hover = true, bare = false, timed = true, className = "" }: {
  lifecycle: Lifecycle;
  label?: ReactNode;
  links?: ChangeLinks;
  writers?: ReadonlyArray<{ title: string | null; state: string; href?: string | null }>;
  at?: number | null;
  hover?: boolean;
  /** Only the track and the word, in no box: for a row or a card that already names the change, where the state is the cell. */
  bare?: boolean;
  /** False: how long the now has lasted is not said, in a row with a column of its own for the time. */
  timed?: boolean;
  className?: string;
}) {
  const t = useT();
  const v = lifecycle.vehicle;
  const Glyph = VEHICLE_GLYPH[v.kind];
  const body = (
    <>
      {bare ? null : <Glyph className="chg-glyph" aria-hidden strokeWidth={2.25} />}
      {bare ? null : <span className="chg-name" data-mono={MONO[v.kind] ? "" : undefined}>{label ?? vehicleName(v)}</span>}
      <ChangeTrack lifecycle={lifecycle} />
      {bare ? (
        <>
          <span className="chg-word">{t(lifecycle.now.word)}{timed ? <NowTime lifecycle={lifecycle} at={at} className="chg-time" /> : null}</span>
          {lifecycle.now.detail ? <span className="chg-detail" title={lifecycle.now.detail}>{lifecycle.now.detail}</span> : null}
        </>
      ) : <NowGlyph lifecycle={lifecycle} />}
    </>
  );
  const aria = `${vehicleName(v)}: ${t(lifecycle.now.word)}, ${t(STAGE_LABEL[lifecycle.now.stage])}`;
  const box = { className: `chg not-prose ${className}`, "data-bare": bare ? "" : undefined, "data-tone": lifecycle.now.tone, "data-change-chip": lifecycle.now.stage, "aria-label": aria };
  const chip = links?.href
    ? <Link href={links.href} {...box}>{body}</Link>
    : <span {...box} tabIndex={hover ? 0 : undefined}>{body}</span>;
  if (!hover) return chip;
  return (
    <HoverCard card={<ChangeJourney lifecycle={lifecycle} links={links} writers={writers} at={at} />} className="w-[340px] p-0">
      {chip}
    </HoverCard>
  );
});

/**
 * A reference pill's state after its name (a pull request, a commit): the chip's track and glyph with no chrome of its
 * own, so `#4501` in a message reads as the same change a branch's chip does.
 */
export const ChangeSegment = memo(function ChangeSegment({ lifecycle }: { lifecycle: Lifecycle }) {
  return (
    <span className="chg-seg" data-tone={lifecycle.now.tone} data-change-segment={lifecycle.now.stage}>
      <Mark id="change.track" quiet><ChangeTrack lifecycle={lifecycle} /></Mark>
      <NowGlyph lifecycle={lifecycle} mark />
    </span>
  );
});

/**
 * Where a record alone says a change ended: one glyph in the now's tone and no track, since the stages were not read. One
 * that landed wears the merge glyph: whether it is out is not known yet, and is not said.
 */
export const ChangeEnd = memo(function ChangeEnd({ at, words = false }: { at: ChangeReference; /** Say it beside the glyph: a card, where a pill only speaks it. */ words?: boolean }) {
  const t = useT();
  const { now } = at.lifecycle;
  const Icon = onlyLanded(at) ? GitMerge : STAGE_GLYPH[now.state];
  return (
    <span className="chg-seg" data-tone={now.tone} data-change-end={now.word}>
      {Icon ? <Icon className="chg-now" aria-hidden strokeWidth={2.5} /> : null}
      <span className={words ? "chg-word" : "sr-only"}>{t(now.word)}</span>
    </span>
  );
});

/** The room a change's state takes on the line, held while it is read so the sentence does not move when it arrives. */
export const ChangeSegmentRoom = () => (
  <span className="chg-seg chg-room" aria-hidden data-change-room="">
    <span className="chg-track">{[0, 1, 2, 3, 4].map((i) => <span key={i} className="chg-pip" />)}</span>
    <span className="chg-now" />
  </span>
);
