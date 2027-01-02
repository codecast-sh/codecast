import { v } from "convex/values";

// The conversation row's record of its person's last turn, and what the automatic continue did about it (recoverQuietTurn.ts).
export const personTurnFields = {
  // When a person last sent the session something that starts a turn, a bare
  // "yes" included (lib/userSend.pinTurnKind; last_turn_origin skips those),
  // or answers the agent's own AskUserQuestion (lib/askAnswer; a machine's close is no answer). The time is the
  // message's own transcript time, the agent machine's clock. A Ship run reads
  // it to see a person take its subject over (cli workflow/subjectPark.ts).
  last_person_turn_at: v.optional(v.number()),
  // Stop holds the automatic continue until a person sends new work.
  quiet_turn_stopped_at: v.optional(v.number()),
  // The person's turn already continued, even if its queue row moves to another seat.
  quiet_turn_continued_at: v.optional(v.number()),
};

/** The person's own switch for that, on the users row (Settings > Profile). Absent is off. */
export const autoContinueFields = { auto_continue_stalled: v.optional(v.boolean()) };
