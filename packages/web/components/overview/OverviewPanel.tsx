"use client";

import { Fragment, useState, type ReactNode } from "react";
import { Check, ChevronDown, CornerDownRight } from "lucide-react";
import { api } from "@codecast/convex/convex/_generated/api";
import { useCoarseNow } from "../../hooks/useCoarseNow";
import { useLocale, useT } from "../../hooks/useI18n";
import { askerLabel, stepTime, type NarrativeStep, type OverviewView } from "../../lib/overviewView";
import { useQueryNoThrow } from "../../hooks/useQueryNoThrow";
import type { FirstLookAsk } from "../../lib/overviewFirstLook";
import { processUserMessage } from "../../lib/messageNavigator";
import { shareTokenArg } from "../../lib/shareTokenScope";
import { messageTime } from "../../lib/recapTileView";
import { SessionStatusLabel } from "../inbox/SessionStatusMark";

type Who = Parameters<typeof askerLabel>[1];
type Jump = (messageId: string, at: number) => void;

/**
 * The overview's body: where the session stands, large, then what was asked
 * for and what came of each, oldest first. Every line opens the message it
 * rests on. Draws only what it is given (lib/overviewView decides). A session
 * with no overview shows `first`: its pinned line and everything people asked,
 * with nothing said about what came of it. That waits for the server to say
 * there is none, so a written overview is never preceded by the lesser view.
 */
export function OverviewPanel({ conversationId, view, first, coveredAt, updating, who, onJump, waiting }: { conversationId: string; view: OverviewView; first: { asks: FirstLookAsk[]; line: string }; coveredAt?: number; updating: boolean; who: Who; onJump: Jump; waiting?: ReactNode }) {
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
        {(view.body === "writing" || view.body === "none") && first.line && <p className="cc-overview-headline">{first.line}</p>}
        {waiting ? <ul className="cc-overview-waiting">{waiting}</ul> : view.needs && (
          <button type="button" className="cc-overview-needs" onClick={() => view.now && onJump(view.now.message_id, view.now.at)}>
            <CornerDownRight aria-hidden />
            <span>{view.needs}</span>
          </button>
        )}
      </section>
      {view.goal && (
        <section className="cc-overview-goal">
          <h3>{t("Goal")}</h3>
          <p>{view.goal}</p>
        </section>
      )}
      {(view.body === "writing" || view.body === "none") && (
        <>
          {first.asks.length > 0 && (
            <section className="cc-overview-goal">
              <h3>{t("Requests")}</h3>
              <ol className="cc-overview-steps">
                {first.asks.map((a) => (
                  <Typed key={a.id} conversationId={conversationId} ask={a} end="asked" time={askedBy(t, a.name, askerLabel(a.asked, who), stepTime(a.at, locale, now))} onJump={onJump} />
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
              <Step step={s} time={stepTime(s.asked.at, locale, now)} who={who} onJump={onJump} />
            </Fragment>
          ))}
          {view.gap?.before === view.steps.length && gap}
          {newAsks.map((a) => (
            <Typed key={a.id} conversationId={conversationId} ask={a} end="new" time={stepTime(a.at, locale, now)} onJump={onJump} />
          ))}
        </ol>
      )}
    </div>
  );
}

/** Longer than this, or over this many lines, a typed message folds. */
const FOLD_CHARS = 420;
const FOLD_LINES = 8;

/** A message as the person typed it, whole. A long one is folded with a control that opens it. */
function Typed({ conversationId, ask, end, time, onJump }: { conversationId: string; ask: { id: string; at: number; text: string; clipped?: boolean }; end: "asked" | "new"; time: string; onJump: Jump }) {
  const t = useT();
  const [open, setOpen] = useState(false);
  const long = !!ask.clipped || ask.text.length > FOLD_CHARS || ask.text.split("\n").length > FOLD_LINES;
  const { data } = useQueryNoThrow(api.messages.webGet, open && ask.clipped ? { id: ask.id, ...shareTokenArg(conversationId) } : "skip");
  const whole = (data as { message?: { content?: string } } | null | undefined)?.message?.content;
  const text = whole ? processUserMessage(whole).display.trim() || ask.text : ask.text;
  return (
    <li className="cc-overview-step" data-end={end}>
      <span className="cc-overview-mark" />
      <button type="button" className="cc-overview-ask" onClick={() => onJump(ask.id, ask.at)}>
        <span className="cc-overview-when">{time}</span>
        <span className="cc-overview-typed" data-folded={(long && !open) || undefined}>{text}</span>
      </button>
      {long && (
        <button type="button" className="cc-overview-fold" aria-expanded={open} aria-label={open ? t("Show less") : t("Show all")} title={open ? t("Show less") : t("Show all")} onClick={() => setOpen(!open)}>
          <ChevronDown aria-hidden />
        </button>
      )}
    </li>
  );
}

/** When a line was asked, after who asked it when that was not the reader. */
function askedBy(t: ReturnType<typeof useT>, name: string | undefined, asker: ReturnType<typeof askerLabel>, time: string): string {
  const from = name ?? (!asker ? "" : "name" in asker ? asker.name : asker.kind === "session" ? t("Another agent") : asker.kind === "trigger" ? t("A trigger") : asker.kind === "someone" ? t("Someone else") : t("The agent"));
  return from ? `${from}, ${time}` : time;
}

function Step({ step, time, who, onJump }: { step: NarrativeStep; time: string; who: Who; onJump: Jump }) {
  const t = useT();
  const end = step.end === "done" ? t("Done") : step.end === "replaced" ? t("Replaced") : t("Not finished");
  return (
    <li className="cc-overview-step" data-end={step.end}>
      <span className="cc-overview-mark" role="img" aria-label={end} title={end}>{step.end === "done" && <Check aria-hidden />}</span>
      <button type="button" className="cc-overview-ask" onClick={() => onJump(step.asked.message_id, step.asked.at)}>
        <span className="cc-overview-when">{askedBy(t, undefined, askerLabel(step.asked, who), time)}</span>
        {step.ask}
      </button>
      {step.outcome && <button type="button" className="cc-overview-outcome" onClick={() => onJump(step.shown.message_id, step.shown.at)}>{step.outcome}</button>}
      {!!step.facts?.length && (
        <ul className="cc-overview-facts">
          {step.facts.map((f) => (
            <li key={`${f.shown.message_id}:${f.text}`}>
              <button type="button" className="cc-overview-fact" onClick={() => onJump(f.shown.message_id, f.shown.at)}>{f.text}</button>
            </li>
          ))}
        </ul>
      )}
      {step.image && (
        <button type="button" className="cc-overview-image" onClick={() => onJump(step.shown.message_id, step.shown.at)} aria-label={t("Open the picture's message")}>
          <img src={step.image} alt="" loading="lazy" />
        </button>
      )}
    </li>
  );
}
