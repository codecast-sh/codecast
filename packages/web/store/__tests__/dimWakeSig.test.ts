import { expect, test } from "bun:test";
import { sessionStructuralSig } from "../inboxStore";

// The phone inbox rebuilds its rows only when sessionsWakeSig moves, so a Dim
// that left the signature alone never repainted on press (PR 471 review).
test("dimming a row changes its structural signature, and a newer turn changes it back", () => {
  const row: any = { _id: "s1", agent_status: "idle", updated_at: 1, last_turn_at: 1000 };
  const before = sessionStructuralSig(row);
  const dimmed = { ...row, inbox_dimmed_at: 2000 };
  expect(sessionStructuralSig(dimmed)).not.toBe(before);
  expect(sessionStructuralSig({ ...dimmed, last_turn_at: 3000 })).toBe(sessionStructuralSig({ ...row, last_turn_at: 3000 }));
});
