import { describe, expect, test } from "bun:test";
import { priorityMoveTargets } from "../priorityMoveTargets";

const row = (short_id: string, workspace: string, ai_rank: number, extra: Record<string, unknown> = {}) =>
  ({ _id: `id-${short_id}`, short_id, title: short_id, workspace, user_id: "me", mine: true, status: "active", ai_rank, person_pos: null, ...extra }) as any;

describe("priorityMoveTargets", () => {
  const rows = [
    row("pri-3", "team:a", 2),
    row("pri-1", "team:a", 1),
    row("pri-9", "user:me", 1),
    row("pri-5", "team:a", 3, { status: "done" }),
    row("pri-6", "team:a", 4, { mine: false, user_id: "bea" }),
    row("pri-7", "team:a", 5, { snoozed_until: Date.now() + 60_000 }),
  ];

  test("the viewer's open priorities by rank, the active workspace first", () => {
    const groups = priorityMoveTargets(rows, "user:me");
    expect(groups.map((g) => [g.workspace, g.targets.map((t) => `#${t.rank} ${t.shortId}`)])).toEqual([
      ["user:me", ["#1 pri-9"]],
      ["team:a", ["#1 pri-1", "#2 pri-3"]],
    ]);
  });

  test("a task's: only its workspace's", () => {
    expect(priorityMoveTargets(rows, "user:me", "team:a").map((g) => g.workspace)).toEqual(["team:a"]);
  });
});
