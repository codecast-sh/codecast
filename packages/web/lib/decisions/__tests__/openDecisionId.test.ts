import { expect, test } from "bun:test";
import { openDecisionId } from "../decisionRows";
import type { SessionDecisionItem } from "../../../store/inboxStore";

const row = (id: string, short: string) => ({ _id: id, short_id: short }) as unknown as SessionDecisionItem;

test("a decision opened from the team view is found among the team's rows", () => {
  const rows = { mine: [row("m1", "sd-1")], workspace: [row("m1", "sd-1"), row("w7", "sd-7339")] };
  expect(openDecisionId(rows, "sd-7339")).toBe("w7");
  expect(openDecisionId(rows, "w7")).toBe("w7");
});

test("Mine is read first, and nothing open names nothing", () => {
  const rows = { mine: [row("m1", "sd-1")], workspace: [] };
  expect(openDecisionId(rows, "sd-1")).toBe("m1");
  expect(openDecisionId(rows, "sd-404")).toBeUndefined();
  expect(openDecisionId(rows, undefined)).toBeUndefined();
});
