"use client";
// A Ship press on a checkout's finished work (docs/architecture/changes.md CH10, rule 13): each session it asks ships
// the change it has open, by name. One with several waits for the person to pick, whether or not the press confirms.
// Mounted from the press until it is sent or backed out of; it draws the confirm, or nothing when one click was enough.
import { useCallback, useRef, useState, type ReactNode } from "react";
import type { ShippedFlow } from "../../../lib/line/flowPool";
import type { CheckoutSessionView } from "../../../lib/line/checkoutsModel";
import { useShipChoice, type ShipChoice } from "../../../hooks/useShipChoice";
import { useWatchEffect } from "../../../hooks/useWatchEffect";
import { ChangeReads } from "../../changes/ChangeReads";
import { SwitchReview } from "../../consequential/ConsequentialSwitch";
import { shipLedgerFor } from "../../consequential/shipLedger";
import { ShipChangePick } from "../widgets/ShipChange";

/** `confirm`: the press is reviewed before anything starts. */
export type Shipping = { label: string; sessions: CheckoutSessionView[]; from: string | null; confirm: boolean };
/** The change each asked session ships, by its conversation; null where it has none open, so its run makes one. */
export type ShippingChanges = ReadonlyMap<string, { short_id: string; title: string } | null>;

/** Reads one session's changes for as long as the press is up. Draws nothing. */
function SessionChoice({ id, onSays }: { id: string; onSays: (id: string, choice: ShipChoice) => void }) {
  const { options, change, pick, waits, reads } = useShipChoice(id, true);
  useWatchEffect(() => onSays(id, { options, change, pick, waits, reads }), [id, options, change, pick, waits, reads, onSays]);
  return <ChangeReads ids={reads} />;
}

export function CheckoutShip({ flow, shipping, labelOf, onClose, onSend, children }: { flow: ShippedFlow; shipping: Shipping; labelOf: (id: string) => string | undefined; onClose: () => void; /** `reviewed`: the person confirmed it, so nothing needs saying after. */ onSend: (changes: ShippingChanges, reviewed: boolean) => void; children?: ReactNode }) {
  const sessions = shipping.sessions.filter((s) => !!s.conversationId);
  const [choices, setChoices] = useState<Readonly<Record<string, ShipChoice>>>({});
  const says = useCallback((id: string, choice: ShipChoice) => setChoices((prev) => ({ ...prev, [id]: choice })), []);
  const held = sessions.map((s) => choices[s.conversationId!]);
  const waits = held.some((c) => c?.waits === "pick") ? "pick" as const : held.some((c) => !c || c.waits) ? "reading" as const : null;
  const [asks, setAsks] = useState(shipping.confirm);
  const sent = useRef(false);
  const send = () => {
    if (sent.current || waits) return;
    sent.current = true;
    onSend(new Map(sessions.map((s, i) => [s.conversationId!, held[i]!.change] as const)), asks);
  };
  // One click ships what has one answer; a session with several changes brings the review up instead.
  useWatchEffect(() => {
    if (asks) return;
    if (waits === "pick") setAsks(true);
    else if (!waits) send();
  }, [asks, waits]);

  const named = (c: ShipChoice | undefined) => (c?.change ? `${c.change.short_id} ${c.change.title}` : !c || c.waits === "reading" ? "reading its changes" : c.waits ? "pick a change" : "a new change");
  const many = sessions.length > 1;
  return (
    <>
      {sessions.map((s) => <SessionChoice key={s.conversationId} id={s.conversationId!} onSays={says} />)}
      {asks ? (
        <SwitchReview
          ledger={shipLedgerFor(flow, shipping.label, sessions.length, { drawn: true, from: shipping.from, labelOf, waits, change: many ? null : held[0]?.change ?? null, each: many ? sessions.map((s, i) => `${s.title}: ${named(held[i])}`) : null })}
          onClose={onClose} onConfirm={send}>
          {children}
          {sessions.map((s, i) => (held[i] && held[i]!.options.length > 1 ? (
            <div key={s.conversationId} className="ck-ship-pick" data-checkout-ship-pick={s.conversationId}>
              {many ? <b>{s.title}</b> : null}
              <ShipChangePick choice={held[i]!} />
            </div>
          ) : null))}
        </SwitchReview>
      ) : null}
    </>
  );
}
