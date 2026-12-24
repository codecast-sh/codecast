"use client";

import { useState } from "react";
import { ChevronDown, ChevronRight } from "lucide-react";
import { useDecisionAnswer } from "../../hooks/useDecisionAnswer";
import { useLocale, useT } from "../../hooks/useI18n";
import { useOneAnswer } from "../../hooks/useOneAnswer";
import { useCoarseNow } from "../../hooks/useCoarseNow";
import { useRecap, useRecapLost, type RecapBulletView } from "../../hooks/useRecap";
import { useRecapSettings, useSessionRecapEnabled } from "../../hooks/useRecapSettings";
import { useSessionWaiting } from "../../hooks/useSessionWaiting";
import type { QueueItem } from "../../lib/decisionQueue";
import { openSessionAtMessage } from "../../lib/openSessionAtMessage";
import { recapDue } from "../../lib/recapSetting";
import { messageTime, recapDrawnNow, recapTileView } from "../../lib/recapTileView";
import { newCountLabel, type StoppedHere } from "../../lib/stoppedHere";
import { Button } from "../ui/button";
import { focusRing, modernFocusRing } from "../ui/styles";
import { MsgChip } from "./MsgChip";

/** The "Since you looked" tile, right under the "you stopped here" line: what is
 *  waiting on the person, what the agent did, what changed. Drawn only when the
 *  person's settings say so for this visit (recapDue), so a session that does
 *  not qualify mounts nothing. What is waiting comes from the session's own open
 *  items, so it shows whether or not the note could be written.
 *
 *  This is a row in a virtualized transcript, so it holds nothing the visit
 *  needs: the note is fed and asked for by the session (useRecapSession), and
 *  the tile only reads it. recapTileView decides what is drawn, and keeps the
 *  tile from moving the rows around it: the row draws what it had when it
 *  mounted or what the last press took, and anything newer is announced in the
 *  one header line and waits for a press. */
export function RecapTile({ conversationId, visit }: { conversationId: string; visit: StoppedHere }) {
  const enabled = useSessionRecapEnabled(conversationId);
  const { prefs, open, setOpen } = useRecapSettings(conversationId);
  if (!enabled || !recapDue(prefs, visit)) return null;
  return <RecapBody conversationId={conversationId} visit={visit} open={open} setOpen={setOpen} />;
}

function RecapBody({ conversationId, visit, open, setOpen }: { conversationId: string; visit: StoppedHere; open: boolean; setOpen: (open: boolean) => void }) {
  const t = useT();
  const recap = useRecap(conversationId, visit.until);
  const lost = useRecapLost(conversationId, visit.until);
  const waiting = useSessionWaiting(conversationId);
  // What this row has drawn: what it had when it mounted, or what the last press took. Anything newer is announced in the line and waits for a press (recapTileView).
  const [drawn, setDrawn] = useState(() => recapDrawnNow(recap, waiting.length));
  const view = recapTileView({ recap, waiting: waiting.length, open, drawn, lost });
  if (view.next !== drawn) setDrawn(view.next);
  if (!view.visible) return null;
  const count = newCountLabel(visit);
  const Chevron = view.expanded ? ChevronDown : ChevronRight;
  const press = () => {
    if (view.press === "reveal") {
      setDrawn(view.take);
      if (!open) setOpen(true);
    } else if (view.press) setOpen(view.press === "unfold");
  };
  // The short words beside the title, quiet: the note is on its way, is ready to open, or will not come.
  const status = view.status && { writing: t("Writing the note"), ready: t("Note ready"), empty: t("Nothing new"), failed: t("No note this time") }[view.status];
  // The header's fill follows the card's corners (its own radius is the card's less the border), and its ring sits inside nothing that clips it.
  const corners = view.body ? "rounded-t-[7px] modern:rounded-t-[9px]" : "rounded-[7px] modern:rounded-[9px]";
  const headerClass = `flex min-h-9 w-full items-center gap-2 px-3 py-2 text-left text-ui text-sol-text ${corners}`;
  const header = (
    <>
      <span aria-hidden className="h-3.5 w-3.5 shrink-0">{view.press && <Chevron className="h-3.5 w-3.5 text-sol-text-dim" />}</span>
      <span className="font-medium">{t("Since you looked")}</span>
      {count && <span className="text-meta text-sol-text-dim">{t("{count} new", { count })}</span>}
      {status && (
        <span data-recap-status={view.status} role="status" className={`flex items-center gap-1.5 text-meta ${view.status === "ready" ? "text-sol-cyan" : "text-sol-text-dim"}`}>
          {view.status === "writing" && <span aria-hidden data-recap-loading className="h-1.5 w-1.5 rounded-full bg-sol-text-dim motion-safe:animate-pulse" />}
          {status}
        </span>
      )}
      {waiting.length > 0 && <span className="ml-auto rounded-full bg-sol-orange/15 px-2 text-meta text-sol-orange" data-recap-waiting-count>{t("{count} waiting", { count: waiting.length })}</span>}
    </>
  );
  return (
    <section data-recap-tile data-open={view.expanded} className="mb-3 rounded-lg border border-sol-border bg-sol-card modern:rounded-card">
      {view.press ? (
        <button type="button" onClick={press} aria-expanded={view.expanded} className={`${headerClass} hover:bg-sol-bg-alt/60 ${focusRing} ${modernFocusRing}`}>{header}</button>
      ) : (
        <div className={headerClass}>{header}</div>
      )}
      {view.body && (
        <div className="flex flex-col gap-3 border-t border-sol-border px-3 py-2.5">
          {view.waitingGroup && (
            <Group title={t("Waiting on you")} data-recap-group="waiting">
              {waiting.map((item) => <WaitingRow key={item.key} item={item} />)}
            </Group>
          )}
          {view.did.length > 0 && <Group title={t("What the agent did")} data-recap-group="did">{view.did.map((b, i) => <Bullet key={i} bullet={b} conversationId={conversationId} />)}</Group>}
          {view.changed.length > 0 && <Group title={t("What changed")} data-recap-group="changed">{view.changed.map((b, i) => <Bullet key={i} bullet={b} conversationId={conversationId} />)}</Group>}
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
