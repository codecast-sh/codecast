// What one transaction may spend on tearing down hidden sessions, and which rows its gesture decided (cleanup.ts applyHideTransition).
//
// One transaction shares one teardown budget. The patch-row cap and the
// cascade's per-lead batch multiplied (25 rows x 20 children each), so a web
// kill of a few leads ran hundreds of teardowns inline, passed the 3s mutation
// limit, and every retry timed out the same way (~1,800 an hour, 2026-11-11).
// Callers ask hideBudgetLeft and schedule what does not fit. The web patches a
// lead and its children together, so a row the cascade already tore down in
// this transaction is not torn down again.
const HIDE_TEARDOWNS_INLINE = 20;
// `decided`: rows this transaction's own gesture names (applyPatches notes them
// first). A cascade never writes over one, whatever order the rows come in:
// the row's own patch is its decision.
// `adoptions`: rows this gesture names only to adopt (a client's close
// adoption, decided by dispatch.ts after the cascade). The cascade leaves their
// adoption to that decision, but still takes one down that goes down with its
// lead (a teammate the client painted as standing before it knew).
type HideTxnState = { spent: number; done: Set<string>; decided: Set<string>; adoptions: Set<string> };
const hideTxnStates = new WeakMap<object, HideTxnState>();
export function hideTxnState(ctx: { db: any }): HideTxnState {
  let state = hideTxnStates.get(ctx);
  if (!state) hideTxnStates.set(ctx, (state = { spent: 0, done: new Set(), decided: new Set(), adoptions: new Set() }));
  return state;
}
export function hideBudgetLeft(ctx: { db: any }): number {
  return Math.max(0, HIDE_TEARDOWNS_INLINE - hideTxnState(ctx).spent);
}
/** The conversation rows a gesture's own patch names, noted before any of them
 *  applies, so no lead's cascade overrides one of them. */
export function noteGestureRows(ctx: { db: any }, ids: Iterable<string>, adoptionIds: Iterable<string> = []): void {
  const txn = hideTxnState(ctx);
  for (const id of ids) txn.decided.add(String(id));
  for (const id of adoptionIds) txn.adoptions.add(String(id));
}

/** Charge `units` of this transaction's hide budget (a unit is about one
 *  teardown's reads; a group scan costs GROUP_SCAN_COST). */
export function spendHideBudget(ctx: { db: any }, units: number): void {
  hideTxnState(ctx).spent += units;
}
/** A lead's group scan (nestedGroupOf: up to two pages of NESTED_GROUP_SCAN
 *  rows) in hide-budget units. */
export const GROUP_SCAN_COST = 8;
