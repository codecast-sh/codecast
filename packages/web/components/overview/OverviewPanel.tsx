"use client";

import { Fragment, type ReactNode } from "react";
import { Check, CornerDownRight } from "lucide-react";
import { useCoarseNow } from "../../hooks/useCoarseNow";
import { useLocale, useT } from "../../hooks/useI18n";
import { askerLabel, stepTime, type NarrativeLine, type OverviewView } from "../../lib/overviewView";
import type { FirstLook } from "../../lib/overviewFirstLook";
import { messageTime } from "../../lib/recapTileView";
import { SessionStatusLabel } from "../inbox/SessionStatusMark";

type Who = Parameters<typeof askerLabel>[1];
type Jump = (messageId: string, at: number) => void;
type Links = { conversationId: string; onJump: Jump };

/**
 * The overview's body: where the session stands, large, then what it is
 * about, the story told through what was asked, oldest first, and what is
 * still to come. Every sentence opens the message it rests on. Draws only what it is given (lib/overviewView decides). Until
 * an overview is written, `first` holds the session's pinned line and what
 * people asked, with nothing said about what came of it.
 */
export function OverviewPanel({ conversationId, view, first, coveredAt, updating, who, onJump, waiting }: { conversationId: string; view: OverviewView; first: FirstLook & { line: string }; coveredAt?: number; updating: boolean; who: Who; onJump: Jump; waiting?: ReactNode }) {
  const t = useT();
  const locale = useLocale();
  const now = useCoarseNow(60_000);
  const time = (at: number) => messageTime(at, locale, now);
  const { newAsks } = view;
  const stamp = view.body !== "ready" ? "" : updating ? t("Updating") : newAsks.length ? t("Before your last message") : coveredAt ? t("As of {time}", { time: time(coveredAt) }) : "";
  const gap = view.gap && <li className="cc-overview-step cc-overview-dim" data-end="gap">{t("{from} to {to} is not covered here. The session is too long to read whole.", { from: time(view.gap.from), to: time(view.gap.to) })}</li>;
  return (
    <div className="cc-overview-body scrollbar-auto" data-overview-body={view.body}>
      <section className="cc-overview-now" data-overview-now>
        <div className="cc-overview-state">
          {view.status && <SessionStatusLabel status={view.status} className="cc-overview-status" />}
          {stamp && <span className="cc-overview-dim" data-updating={updating || undefined}>{stamp}</span>}
        </div>
        {view.body === "ready" && (
          <>
            <button type="button" className="cc-overview-headline" onClick={() => view.now && onJump(view.now.message_id, view.now.at)}>{view.headline}</button>
            {view.detail && <p className="cc-overview-detail">{view.detail}</p>}
          </>
        )}
        {view.body !== "ready" && first.line && <p className="cc-overview-headline">{first.line}</p>}
        {waiting ? <ul className="cc-overview-waiting">{waiting}</ul> : view.needs && (
          <button type="button" className="cc-overview-needs" onClick={() => view.now && onJump(view.now.message_id, view.now.at)}>
            <CornerDownRight aria-hidden />
            <span>{view.needs}</span>
          </button>
        )}
      </section>
      {view.about && (
        <section className="cc-overview-part">
          <h3>{t("About")}</h3>
          <p>{view.about}</p>
        </section>
      )}
      {view.body !== "ready" && (
        <>
          {first.asks.length > 0 && (
            <section className="cc-overview-part">
              <h3>{t("Requests")}</h3>
              <ol className="cc-overview-steps">
                {first.asks.map((a, i) => (
                  <Fragment key={a.id}>
                    {i === 1 && first.between > 0 && <li className="cc-overview-step cc-overview-dim" data-end="gap">{t("{count, plural, one {# more request} other {# more requests}}", { count: first.between })}</li>}
                    <li className="cc-overview-step" data-end="asked">
                      <span className="cc-overview-mark" />
                      <button type="button" className="cc-overview-ask" onClick={() => onJump(a.id, a.at)}>
                        <span className="cc-overview-when">{askedBy(t, a.name, askerLabel(a.asked, who), stepTime(a.at, locale, now))}</span>
                        {a.text}
                      </button>
                    </li>
                  </Fragment>
                ))}
              </ol>
            </section>
          )}
          <p className="cc-overview-reading cc-overview-dim" role="status" data-updating={view.body === "writing" || undefined}>
            {view.body === "writing" ? t("Reading the session") : t("The overview could not be written. It is tried again the next time you open this.")}
          </p>
        </>
      )}
      {(view.steps.length > 0 || newAsks.length > 0) && (
        <ol className="cc-overview-steps">
          {view.steps.map((s, i) => (
            <Fragment key={`${s.asked.message_id}:${s.ask}`}>
              {view.gap?.before === i && gap}
              <Step step={s} time={stepTime(s.asked.at, locale, now)} who={who} conversationId={conversationId} onJump={onJump} />
            </Fragment>
          ))}
          {view.gap?.before === view.steps.length && gap}
          {newAsks.map((a) => (
            <li key={a.id} className="cc-overview-step" data-end="new">
              <span className="cc-overview-mark" />
              <button type="button" className="cc-overview-ask" onClick={() => onJump(a.id, a.at)}>
                <span className="cc-overview-when">{stepTime(a.at, locale, now)}</span>
                {a.text}
              </button>
            </li>
          ))}
        </ol>
      )}
      {view.left.length > 0 && (
        <section className="cc-overview-part">
          <h3>{t("Still to do")}</h3>
          <ul className="cc-overview-left">
            {view.left.map((l) => <li key={l.text}><Sentence line={l} conversationId={conversationId} onJump={onJump} /></li>)}
          </ul>
        </section>
      )}
    </div>
  );
}

/** One sentence of the overview. A link and not a button, so a story wraps as one passage, and a click with a modifier opens the message in a tab of its own. */
function Sentence({ line, conversationId, onJump }: { line: NarrativeLine } & Links) {
  return (
    <a
      href={`/conversation/${conversationId}#msg-${line.message_id}`}
      className="cc-overview-line"
      onClick={(e) => {
        if (e.button !== 0 || e.metaKey || e.ctrlKey || e.shiftKey || e.altKey) return;
        e.preventDefault();
        onJump(line.message_id, line.at);
      }}
    >
      {line.text}
    </a>
  );
}

/** When a line was asked, after who asked it when that was not the reader. */
function askedBy(t: ReturnType<typeof useT>, name: string | undefined, asker: ReturnType<typeof askerLabel>, time: string): string {
  const from = name ?? (!asker ? "" : "name" in asker ? asker.name : asker.kind === "session" ? t("Another agent") : asker.kind === "trigger" ? t("A trigger") : asker.kind === "someone" ? t("Someone else") : t("The agent"));
  return from ? `${from}, ${time}` : time;
}

function Step({ step, time, who, conversationId, onJump }: { step: OverviewView["steps"][number]; time: string; who: Who } & Links) {
  const t = useT();
  const end = step.end === "done" ? t("Done") : step.end === "replaced" ? t("Replaced") : t("Not finished");
  return (
    <li className="cc-overview-step" data-end={step.end}>
      <span className="cc-overview-mark" role="img" aria-label={end} title={end}>{step.end === "done" && <Check aria-hidden />}</span>
      <button type="button" className="cc-overview-ask" onClick={() => onJump(step.asked.message_id, step.asked.at)}>
        <span className="cc-overview-when">{askedBy(t, undefined, askerLabel(step.asked, who), time)}</span>
        {step.ask}
      </button>
      {step.story.length > 0 && <p className="cc-overview-story">{step.story.map((l, i) => <Fragment key={i}>{i > 0 && " "}<Sentence line={l} conversationId={conversationId} onJump={onJump} /></Fragment>)}</p>}
      {step.image && (
        <button type="button" className="cc-overview-image" onClick={() => { const at = step.pictured ?? step.shown; onJump(at.message_id, at.at); }} aria-label={t("Open the picture's message")}>
          <img src={step.image} alt="" loading="lazy" />
        </button>
      )}
    </li>
  );
}
