// Who decides for which areas, and sharing the open decisions out by them
// (convex/decisionAreas.ts, decisionShareOut.ts). Two writes, each painted on
// the click and riding `dispatch` to the side effect of the same name:
//
// - applyDecisionAreas: the map "Change areas" previewed, painted on each
//   member's teamMembers row (focus_project_ids, takes_decisions). A member
//   the map leaves out keeps no areas, as the server applies it.
// - shareOutDecisions: the moves Share out previewed, painted on each
//   decision's row: it is the new owner's alone, held by them. The server
//   applies a move only when the rule still gives it to them; the echo
//   settles any it skipped.
//
// - snoozeDecision: the viewer parks an open decision until a time and/or a
//   task, plan or decision finishing, with a note on what it waits for, or
//   brings it back (no time, no thing): out of their queue, with the park on
//   the row (convex decisionSnooze, shared contracts decisionPark).
//
// Spread into the org slice (orgSlice createOrgSlice), so the store gains
// them without a line of its own.
import { action } from "./mutativeMiddleware";
import type { AreaAssignment } from "@codecast/shared/contracts/decisionAreas";
import { teamMembersOf } from "../lib/activeTeam";
import { cleanParkNote, type ParkedOn } from "@codecast/shared/contracts/decisionPark";

/** A park as the picker hands it over: the note, and the picked thing whole, so the row paints it at once. */
export type DecisionPark = { note?: string; on?: ParkedOn };

export type ShareOutMoveInput = { decision_id: string; to: string };

export type DecisionAreasSliceActions = {
  applyDecisionAreas: (teamId: string, assignments: AreaAssignment[]) => void;
  shareOutDecisions: (teamId: string, moves: ShareOutMoveInput[]) => void;
  snoozeDecision: (decisionId: string, until: number | null, park?: DecisionPark) => void;
};

export function createDecisionAreasSlice(): DecisionAreasSliceActions {
  return {
    // The server takes the thing by its short id (the dispatch arg); the row paints it whole.
    snoozeDecision: action(function (this: any, decisionId: string, until: number | null, park?: DecisionPark) {
      const row = this.sessionDecisions[decisionId];
      if (!row || row.status !== "pending") return;
      const timed = until !== null && until > Date.now();
      const on = park?.on ?? null;
      row.snoozed_until = timed ? until : null;
      row.parked_on = on;
      // A park writes its note; bringing it back keeps the note unless it names one ("" clears it: an undo).
      if (timed || on || (park && "note" in park)) row.park_note = cleanParkNote(park?.note) ?? null;
      row.in_queue = !timed && !on;
      const detail = this.decisionDetails[decisionId];
      if (detail) detail.decision = { ...row };
    }) as DecisionAreasSliceActions["snoozeDecision"],

    applyDecisionAreas: action(function (this: any, _teamId: string, assignments: AreaAssignment[]) {
      const given = new Map(assignments.map((a) => [String(a.user_id), a]));
      for (const m of teamMembersOf(this)) {
        if (m.is_bot) continue;
        const a = given.get(String(m._id));
        m.focus_project_ids = a ? [...a.project_ids] : [];
        if (a) m.takes_decisions = a.takes_decisions;
      }
    }) as DecisionAreasSliceActions["applyDecisionAreas"],

    shareOutDecisions: action(function (this: any, _teamId: string, moves: ShareOutMoveInput[]) {
      const me = String(this.currentUser?._id ?? "");
      const now = Date.now();
      for (const mv of moves) {
        const row = this.sessionDecisions?.[mv.decision_id];
        if (!row || row.status !== "pending") continue;
        row.holder = { kind: "user", id: mv.to };
        row.holder_key = `user:${mv.to}`;
        row.asked_user_ids = [mv.to];
        row.in_queue = mv.to === me;
        row.snoozed_until = null; // a park sits on the queue row the move replaces
        row.parked_on = null;
        row.updated_at = now;
      }
    }) as DecisionAreasSliceActions["shareOutDecisions"],
  };
}
