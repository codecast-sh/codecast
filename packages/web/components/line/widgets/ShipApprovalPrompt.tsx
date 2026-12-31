"use client";
// A person typed "ship" in a session whose change touches judged files (ct-100350): the thread lists those files, each
// with the sessions that wrote it, and one button. Its click approves exactly that list, as a press on Ship's confirm
// does (convex changeApprovals.recordPress), so the run the session starts needs no card for them. It is for one change,
// picked where the session has several open.
import { useState } from "react";
import { useShipChoice } from "../../../hooks/useShipChoice";
import type { ShipRefusal } from "../../../hooks/useShipPress";
import { ChangeReads } from "../../changes/ChangeReads";
import { useInboxStore } from "../../../store/inboxStore";
import { usePressApproval } from "../../../hooks/usePressApproval";
import { typedShip } from "../../../lib/ship/judgedEdits";
import { ShipChangePick, ShipRefused } from "./ShipChange";
import "../../ship/ship.css";

type Msg = { _id?: string; role?: string; content?: string | null };

export function ShipApprovalPrompt({ conversationId }: { conversationId: string }) {
  // Only the id of the newest typed ship, so the thread's other messages never wake this.
  const shipId = useInboxStore((s) => typedShip(((s.messages as Record<string, Msg[]>)[conversationId] ?? [])));
  const [done, setDone] = useState<string | null>(null);
  const approval = usePressApproval(conversationId, !!shipId && done !== shipId);
  const [refusal, setRefusal] = useState<ShipRefusal | null>(null);
  const shown = !!shipId && done !== shipId && !!approval.files?.length;
  const choice = useShipChoice(conversationId, shown);
  if (!shown || !approval.files) return null;
  const approve = async () => {
    const change = choice.change?.short_id ?? null;
    const said = await approval.record(change ?? undefined);
    setRefusal(said.refused ? { why: said.refused, change } : null);
    if (said.recorded) setDone(shipId);
  };
  return (
    <section className="shp-approve" data-ship-approve={shipId}>
      <ChangeReads ids={choice.reads} />
      <header><b>Approve these judged files</b><span>they judge changes, so this click is the approval</span></header>
      <ul>{approval.files.map((f) => <li key={f.path}><code>{f.path}</code><span>{f.writers.length ? f.writers.join(", ") : "writer not known"}</span></li>)}</ul>
      <ShipChangePick choice={choice} />
      <button type="button" className="sj-btn" data-primary disabled={!!choice.waits} title={choice.waits === "pick" ? "Pick a change" : undefined} onClick={() => void approve()} data-ship-approve-go>Approve {approval.files.length === 1 ? "it" : `all ${approval.files.length}`}</button>
      <ShipRefused refusal={refusal} />
    </section>
  );
}
