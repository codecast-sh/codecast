"use client";

import { useState } from "react";
import { ChevronDown, ChevronRight } from "lucide-react";
import { useDecisionAnswer } from "../../hooks/useDecisionAnswer";
import { useLocale, useT } from "../../hooks/useI18n";
import { useOneAnswer } from "../../hooks/useOneAnswer";
import { useCoarseNow } from "../../hooks/useCoarseNow";
import { useRecap, type RecapBulletView } from "../../hooks/useRecap";
import { useRecapSettings } from "../../hooks/useRecapSettings";
import { useSessionWaiting } from "../../hooks/useSessionWaiting";
import type { QueueItem } from "../../lib/decisionQueue";
import { openSessionAtMessage } from "../../lib/openSessionAtMessage";
import { recapDue } from "../../lib/recapSetting";
import { newCountLabel, type StoppedHere } from "../../lib/stoppedHere";
import { Button } from "../ui/button";
import { MsgChip } from "./MsgChip";

/** The "Since you looked" tile, right under the "you stopped here" line: what is
 *  waiting on the person, what the agent did, what changed. Drawn only when the
 *  person's settings say so for this visit (recapDue), so a session that does
 *  not qualify mounts nothing and asks for nothing. What is waiting comes from
 *  the session's own open items, so it shows whether or not the note could be written. */
export function RecapTile({ conversationId, visit }: { conversationId: string; visit: StoppedHere }) {
  const { prefs, open, setOpen } = useRecapSettings(conversationId);
  if (!recapDue(prefs, visit)) return null;
  return <RecapBody conversationId={conversationId} visit={visit} open={open} setOpen={setOpen} />;
}

function RecapBody({ conversationId, visit, open, setOpen }: { conversationId: string; visit: StoppedHere; open: boolean; setOpen: (open: boolean) => void }) {
  const t = useT();
  const recap = useRecap(conversationId, visit.until, open);
  const waiting = useSessionWaiting(conversationId);
  // A press on the header keeps the tile: an empty note that goes away by itself must not take what was just pressed with it.
  const [pressed, setPressed] = useState(false);
  const did = recap?.bullets.filter((b) => b.group === "did") ?? [];
  const changed = recap?.bullets.filter((b) => b.group === "changed") ?? [];
  // A note the model could not write (or an error) leaves the tile with what is waiting, and nothing to wait for.
  // A note being written again, or one whose rewrite failed, still holds its old bullets: those are drawn, never a skeleton.
  const failed = recap?.status === "failed" && !did.length && !changed.length;
  const ready = recap?.status === "ready";
  const hasBullets = did.length > 0 || changed.length > 0;
  if (failed && !waiting.length) return null;
  if (open && ready && !pressed && !waiting.length && !hasBullets) return null;
  const count = newCountLabel(visit);
  const Chevron = open ? ChevronDown : ChevronRight;
  return (
    <section data-recap-tile data-open={open} className="mb-3 rounded-lg border border-sol-border bg-sol-card">
      <button
        type="button"
        onClick={() => { setPressed(true); setOpen(!open); }}
        aria-expanded={open}
        className="flex w-full items-center gap-2 px-3 py-2 text-left text-ui text-sol-text hover:bg-sol-bg-alt/60"
      >
        <Chevron aria-hidden className="h-3.5 w-3.5 shrink-0 text-sol-text-dim" />
        <span className="font-medium">{t("Since you looked")}</span>
        {count && <span className="text-meta text-sol-text-dim">{t("{count} new", { count })}</span>}
        {waiting.length > 0 && <span className="ml-auto rounded-full bg-sol-orange/15 px-2 text-meta text-sol-orange" data-recap-waiting-count>{t("{count} waiting", { count: waiting.length })}</span>}
      </button>
      {open && (waiting.length > 0 || !ready || hasBullets) && (
        <div className="flex flex-col gap-3 border-t border-sol-border px-3 py-2.5">
          {waiting.length > 0 && (
            <Group title={t("Waiting on you")} data-recap-group="waiting">
              {waiting.map((item) => <WaitingRow key={item.key} item={item} />)}
            </Group>
          )}
          {!ready && !failed && !hasBullets && <Skeleton />}
          {did.length > 0 && <Group title={t("What the agent did")} data-recap-group="did">{did.map((b, i) => <Bullet key={i} bullet={b} conversationId={conversationId} />)}</Group>}
          {changed.length > 0 && <Group title={t("What changed")} data-recap-group="changed">{changed.map((b, i) => <Bullet key={i} bullet={b} conversationId={conversationId} />)}</Group>}
        </div>
      )}
    </section>
  );
}

function Group({ title, children, ...rest }: { title: string; children: React.ReactNode; "data-recap-group": string }) {
  return (
    <div {...rest} className="flex flex-col gap-1.5">
      <h4 className="text-mark uppercase tracking-wide text-sol-text-dim">{title}</h4>
      <ul className="m-0 flex list-none flex-col gap-1.5 p-0">{children}</ul>
    </div>
  );
}

function Skeleton() {
  return (
    <div aria-hidden data-recap-loading className="flex flex-col gap-2">
      <div className="h-3 w-3/4 rounded bg-sol-border/60" />
      <div className="h-3 w-1/2 rounded bg-sol-border/60" />
    </div>
  );
}

/** The time a message was written: the clock for today, the day and the clock before that. */
function messageTime(at: number, locale: string, now: number): string {
  const today = new Date(now).toDateString() === new Date(at).toDateString();
  return new Intl.DateTimeFormat(locale, today ? { hour: "numeric", minute: "2-digit" } : { month: "short", day: "numeric", hour: "numeric", minute: "2-digit" }).format(at);
}

/** A bullet and the chip that opens the message it came from. Ask's chip says `msg N`, the line the transcript reader prints; a note counts its own messages, so its chip reads the time and the two numbers are never confused. */
function Bullet({ bullet, conversationId }: { bullet: RecapBulletView; conversationId: string }) {
  const locale = useLocale();
  // From a hook, so a compiled Bullet still drops the date once the day turns.
  const now = useCoarseNow(60_000);
  const label = messageTime(bullet.at, locale, now);
  return (
    <li className="flex items-baseline gap-2 text-ui leading-snug text-sol-text" data-recap-bullet>
      <span className="min-w-0 flex-1">{bullet.text}</span>
      <MsgChip messageId={bullet.message_id} onJump={(id) => openSessionAtMessage(conversationId, id)}>{label}</MsgChip>
    </li>
  );
}

/** Scroll to this session's own card (the dock or the decision card): a split view holds several, and only this session's is the one meant. */
function openCard(conversationId: string): void {
  [...document.querySelectorAll("[data-session-decision]")].find((el) => el.getAttribute("data-session-decision") === conversationId)?.scrollIntoView({ block: "center" });
}

/** One open question or decision with its own answer controls: the same answer model the decision card and the dock use. */
function WaitingRow({ item }: { item: QueueItem }) {
  const t = useT();
  const { question, options, answer, held, isPermissionCard, isInfraDialog } = useDecisionAnswer(item);
  const { answered, pick } = useOneAnswer(answer);
  const answerable = options.length > 0 && !isPermissionCard && !isInfraDialog;
  return (
    <li className="flex flex-col gap-1.5" data-recap-waiting={item.key}>
      <span className="text-ui font-medium leading-snug text-sol-text">{question || item.question}</span>
      <span className="flex flex-wrap gap-1.5">
        {answerable
          ? options.map((o) => (
              <Button key={o.index} type="button" size="sm" variant="outline" data-option={o.index} disabled={answered || !!held(o.index)} title={held(o.index) ?? o.description} onClick={() => pick(o.index)}>
                {o.label.replace(" (Recommended)", "")}
              </Button>
            ))
          : (
              <Button type="button" size="sm" variant="outline" onClick={() => openCard(item.conversationId)}>
                {t("Open")}
              </Button>
            )}
      </span>
    </li>
  );
}
