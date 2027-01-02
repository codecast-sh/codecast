import { current, isDraft } from "mutative";
import { CLOSED_PROPOSAL_TEXT, closedOrgChangeRow } from "@codecast/shared/contracts/closedProposal";

/** A proposal's changes are fetched only while it is open on screen, its list row all the time. So a row that says a
 *  change is closed to this person (its charter was limited) closes the copy held from before. */
export function closeHeldChanges(draft: any, table: Record<string, { _id: string; closed?: number[] }>): void {
  const closed = new Map(Object.values(table).flatMap((p) => (p.closed?.length ? [[p._id, p.closed] as const] : [])));
  if (!closed.size) return;
  for (const c of Object.values((draft?.orgProposalChanges ?? {}) as Record<string, any>)) {
    if (closed.get(c.proposal_id)?.includes(c.seq) && c.rationale !== CLOSED_PROPOSAL_TEXT) draft.orgProposalChanges[c._id] = closedOrgChangeRow(isDraft(c) ? current(c) : c);
  }
}
