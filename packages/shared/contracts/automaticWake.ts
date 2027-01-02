// Lines the server writes into a session as plain words, with no wrapper to
// tell them from what a person typed. The id each one is queued under is the
// only mark that lasts: the stored message keeps it as `client_id`. A sender of
// unwrapped words adds its id's opening here; a wrapped line
// (<session-message>, <scheduled-task>) is known by its wrapper.
const AUTOMATIC_WAKE_IDS = [
  "task-wait:", // a blocker cleared or changed (convex lib/waitSetters)
  "waiting-on:", // what `cast state --on` waited for happened (lib/waitingOn, lib/personWait)
  "approval-mechanism:", // a review is asked for its missing answer (lib/changeApprovalCards)
  "seat-held:", // a role stayed on the session before this one (handoff)
];

/** Whether the server wrote this message by itself, told by the id it was queued under. */
export function isAutomaticWakeId(clientId: string | null | undefined): boolean {
  return !!clientId && AUTOMATIC_WAKE_IDS.some((prefix) => clientId.startsWith(prefix));
}

/** Whether something other than a person sent this row. `queued` is the answer a narrow row carries in place of its id. */
export function isProgramSent(row: { client_id?: string | null; queued?: string | null }): boolean {
  return row.queued === "program" || isAutomaticWakeId(row.client_id);
}
