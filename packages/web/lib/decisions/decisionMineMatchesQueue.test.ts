import { describe, expect, test } from "bun:test";
import { queuesDecision } from "../decisionQueue";
import { inTab } from "./decisionRows";

// ct-104783: the Decisions page's Mine list must hold every decision the
// one-at-a-time queue (and the sidebar count) shows as waiting on the viewer.
// Otherwise Mine says "Nothing waits on you" while the queue still holds one.

const ME = "u1";
const row = (id: string, over: Record<string, unknown>) => ({
  _id: id, short_id: `sd-${id}`, status: "pending", blocking: true, created_at: 1_800_000_000_000,
  options: [{ label: "Yes" }, { label: "No" }], question: `Q${id}`, ...over,
}) as any;

const queued = [
  ["held by a role, asked of me", row("role", { holder: { kind: "role", id: "r1" }, asked_user_ids: [ME] })],
  ["held by a teammate, asked of me", row("held", { holder: { kind: "user", id: "u2" }, asked_user_ids: [ME] })],
  ["asked of a teammate and me, me second", row("second", { asked_user_ids: ["u2", ME] })],
] as const;

describe("Mine holds what the queue shows", () => {
  for (const [name, d] of queued) {
    test(name, () => {
      // Either side may change, but the queue may never show what Mine hides.
      expect({ queue: queuesDecision(d, ME), mine: inTab(d, "mine", ME) }).not.toEqual({ queue: true, mine: false });
    });
  }
});
