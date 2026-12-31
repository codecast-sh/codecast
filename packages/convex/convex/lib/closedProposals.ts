// A proposal is read with its workspace's access, and the charter it quotes
// with the charter's own. This is the one place that puts the two together, as
// the proposal is read: every surface that shows one, or sends words from one
// somewhere, takes it from here and names who reads it.
import { closeOrgProposal } from "@codecast/shared/contracts/closedProposal";
import { describeOrgChange, orgChangeDependencies } from "@codecast/shared/contracts/orgProposal";
import type { DocViewer } from "./limitedDoc";
import { allRolesInBoundary } from "./orgAccess";
import { textLimitedFrom } from "./roleDocs";

type Ctx = { db: any };

/** The handle of the role whose charter this change holds text of. A role still to be made has no charter yet. */
const quotesCharterOf = (row: any): string | null => {
  const change = row.change;
  if (change.kind !== "charter_edit" && !(change.kind === "role" && change.charter && row.status !== "proposed")) return null;
  return String(change.handle).trim().replace(/^@/, "").toLowerCase();
};

/** The changes `viewer` may not read, and the charters they are about. A role is found by any handle it has had, retired ones too. */
async function closedTo(ctx: Ctx, viewer: DocViewer, proposal: any, rows: any[]): Promise<{ seqs: Set<number>; texts: string[] }> {
  const out = { seqs: new Set<number>(), texts: [] as string[] };
  if (!rows.some(quotesCharterOf)) return out;
  const roles = await allRolesInBoundary(ctx, proposal);
  const shut = new Map<string, string[]>();
  for (const row of rows) {
    const handle = quotesCharterOf(row);
    if (!handle) continue;
    if (!shut.has(handle)) {
      const texts: string[] = [];
      for (const role of roles) {
        if (role.handle !== handle && String(role.short_id).toLowerCase() !== handle && !(role.previous_handles ?? []).includes(handle)) continue;
        const text = await textLimitedFrom(ctx, role, "charter", viewer);
        if (text !== null) texts.push(text);
      }
      shut.set(handle, texts);
    }
    if (shut.get(handle)!.length) out.seqs.add(row.seq);
  }
  out.texts = [...shut.values()].flat();
  return out;
}

/** The proposal and its changes as `viewer` may read them; null is a text others read. `closed` lists the changes that are shut. */
export async function proposalAsReadBy<P extends { title: string }, R extends { seq: number; change: any }>(
  ctx: Ctx, viewer: DocViewer, proposal: P, rows: R[],
): Promise<{ proposal: P; rows: R[]; closed: number[]; words: (text: string) => string }> {
  const { seqs, texts } = await closedTo(ctx, viewer, proposal, rows);
  if (!seqs.size) return { proposal, rows, closed: [], words: (text) => text };
  return { ...closeOrgProposal(proposal, rows as any, seqs, texts) as { proposal: P; rows: R[]; words: (text: string) => string }, closed: [...seqs].sort((a, b) => a - b) };
}

/** One change in one sentence, as `viewer` may read it. */
export async function changeLineFor(ctx: Ctx, viewer: DocViewer, proposal: { title: string }, change: { seq: number; change: any }): Promise<string> {
  return describeOrgChange((await proposalAsReadBy(ctx, viewer, proposal, [change])).rows[0].change);
}

/** Refuses an accept of what the person can't read. Nothing is marked failed, so whoever can open the charter still decides it. */
export function refuseClosedAccept(shortId: string, closed: ReadonlyArray<number>): void {
  if (closed.length) throw new Error(`${closed.map((seq) => `${shortId}#${seq}`).join(", ")} changes a charter limited to its owner: only someone who can open the charter can accept it`);
}

/** What the org log says of the proposal an entry came from: its title and its ask's, as `viewer` may read them. */
export async function proposalNamesFor<B extends { proposal?: { id: any; title?: string }; ask?: { title: string } }>(ctx: Ctx, viewer: DocViewer, batch: B): Promise<Pick<B, "proposal" | "ask">> {
  const row = batch.proposal ? await ctx.db.get(batch.proposal.id) : null;
  if (!row) return { proposal: batch.proposal, ask: batch.ask };
  const rows = await ctx.db.query("org_proposal_changes").withIndex("by_proposal", (q: any) => q.eq("proposal_id", row._id)).collect();
  const { words } = await proposalAsReadBy(ctx, viewer, row, rows);
  return {
    proposal: batch.proposal?.title ? { ...batch.proposal, title: words(batch.proposal.title) } : batch.proposal,
    ask: batch.ask ? { ...batch.ask, title: words(batch.ask.title) } : undefined,
  };
}

/** A proposal's change rows as a client draws them: each with its line and what it depends on. */
export function changeRowsForClient(rows: any[]) {
  const depends = orgChangeDependencies(rows.filter((c) => c.status !== "removed").map((c) => ({ seq: c.seq, change: c.change })));
  return rows.map((c) => ({ ...c, line: describeOrgChange(c.change), depends: depends[c.seq] }));
}

// A removed change (S18) is neither to decide nor decided: the page shows
// it struck through, and "N of M decided" shrinks by it.
export const countsOf = (all: any[]) => ({
  total: all.filter((c) => c.status !== "removed").length,
  decided: all.filter((c) => c.status !== "proposed" && c.status !== "removed").length,
  applied: all.filter((c) => c.status === "applied").length,
  failed: all.filter((c) => c.status === "failed").length,
  skipped: all.filter((c) => c.status === "skipped").length,
});
