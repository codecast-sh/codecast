import { describe, expect, test } from "bun:test";
import { closeTooltip } from "@codecast/shared/contracts/closeKind";
import { closeFactsInStore } from "../closeFactsInStore";

// ct-102822: Close already unpins a pinned session (store hideSessionInDraft
// clears is_pinned), but the tooltip on the card (SessionCloseTip, via
// closeFactsInStore) never says so, so people press Unpin first. Unpin moves
// the row out of the pinned group and Close then opens the wrong neighbour.
const NOW = 1_800_000_000_000;
const quiet = { message_count: 12, agent_status: "idle", updated_at: NOW - 60_000, last_heartbeat: NOW - 60_000 };

describe("Close on a pinned session", () => {
  test("the tooltip says Close also unpins it", () => {
    const row = { _id: "s1", ...quiet, is_pinned: true, inbox_pinned_at: NOW - 3_600_000 };
    const words = closeTooltip(closeFactsInStore({ sessions: { s1: row } }, row as any, NOW));
    expect(words.toLowerCase()).toContain("unpin");
  });

  test("an unpinned session's tooltip does not mention unpinning", () => {
    const row = { _id: "s2", ...quiet };
    const words = closeTooltip(closeFactsInStore({ sessions: { s2: row } }, row as any, NOW));
    expect(words.toLowerCase()).not.toContain("unpin");
  });
});
