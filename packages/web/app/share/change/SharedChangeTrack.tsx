"use client";
// The parts of a shared change's page: what it is, its now, and its track with the times on it (docs/architecture/changes.md CH2,
// CH14). Every status word and tone here is the lifecycle's own, as the server sent it.
import type { SharedCodeChange } from "@codecast/shared/contracts/codeChange";
import { STAGE_STANDS, nowElapsed, sentence, type LifecycleNow, type StageState } from "@codecast/shared/changeLifecycle";
import { formatDateFull, formatDateSmart } from "@codecast/shared/time";
import { useActiveT } from "../../../hooks/useActiveT";
import { useNowWhen } from "../../../hooks/useCoarseNow";
import { sharedMoments } from "../../../lib/changes/sharedMoments";
import { STAGE_GLYPH } from "../../../lib/changes/stageGlyph";
import { TYPE_ICON } from "../../../lib/entityCardAccent";
import "./change.css";

/** Where the change stands, and for how long while it moves. */
export function SharedChangeNow({ now }: { now: SharedCodeChange["now"] }) {
  const t = useActiveT();
  const held = now as LifecycleNow;
  const elapsed = nowElapsed(held, useNowWhen((at) => nowElapsed(held, at) ?? "", 15_000));
  return (
    <span className="chs-now" data-tone={now.tone}>
      {sentence(t(now.word))}
      {elapsed && <time>{elapsed}</time>}
    </span>
  );
}

/** What this change is, before anything about it: a stranger knows no other kind of object here. */
export function SharedChangeKind() {
  const t = useActiveT();
  const Glyph = TYPE_ICON.change;
  return <span className="chs-kind"><Glyph aria-hidden />{t("Code change")}</span>;
}

/** A now nothing has happened in yet, or nothing is known of, draws an empty bar. */
const HOLLOW: ReadonlySet<string> = new Set(["idle", "waiting", "unknown"]);

/** The five stages as one track: bars across where there is room, a rail down the side where there is not. */
export function SharedChangeTrack({ change }: { change: SharedCodeChange }) {
  const t = useActiveT();
  const moments = sharedMoments(change);
  const at = useNowWhen((now) => moments.map((m) => formatDateSmart(m.at, now)).join("|"), 30_000);
  return (
    <div className="chs-scope">
      <ol className="chs-track" data-tone={change.now.tone} aria-label={t("Stages")}>
        {change.stages.map((s) => {
          const isNow = s.id === change.now.stage;
          // For a reader who hears the track: what a bar with no words beside it stands for.
          const heard = isNow ? change.now.word : s.note ? null : STAGE_STANDS[s.state as StageState];
          const Glyph = STAGE_GLYPH[s.state as StageState];
          const hollow = isNow && (HOLLOW.has(s.state) || (s.state === "stopped" && !change.started_at));
          return (
            <li key={s.id} data-stage={s.id} data-state={s.state} data-now={isNow ? "" : undefined} data-hollow={hollow ? "" : undefined} aria-current={isNow ? "step" : undefined}>
              <i aria-hidden />
              <b>{Glyph && <Glyph aria-hidden strokeWidth={s.state === "failed" ? 3 : 2.5} />}{t(s.label)}</b>
              {heard && <span className="sr-only">{sentence(t(heard))}</span>}
              <span className="chs-times">
                {s.note && <span>{t(s.note)}</span>}
                {moments.filter((m) => m.stage === s.id).map((m) => (
                  <time key={m.label} dateTime={new Date(m.at).toISOString()} title={formatDateFull(m.at)}>
                    {/* Under a stage of the same name, the name is already there. */}
                    {m.label !== s.label && <><span>{t(m.label)}</span>{" "}</>}
                    <span>{formatDateSmart(m.at, at)}</span>
                  </time>
                ))}
              </span>
            </li>
          );
        })}
      </ol>
    </div>
  );
}
