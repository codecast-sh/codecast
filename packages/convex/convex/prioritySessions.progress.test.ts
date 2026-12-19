// A priority's progress (priorities.ts cliSet --progress, priorityRead): its
// session's estimates against the done condition, reset by a goal change.
// Synthetic data only.
import { describe, expect, setDefaultTimeout, test } from "bun:test";
import { ADA, BEA, pri, world } from "./prioritySessions.testkit";

setDefaultTimeout(60_000);

describe("cast priorities set --progress", () => {
  test("set --progress records an estimate against the done condition; a goal change resets it; show reads every event, a list the current estimate", async () => {
    const w = await world();
    await w.seatSession();
    const set = (args: Record<string, unknown>) => w.t.mutation(pri.cliSet, { api_token: ADA, short_id: "pri-1", conversation_id: "uuid-jx7pri1", ...args });
    const show = (token = ADA) => w.t.query(pri.cliShow, { api_token: token, short_id: "pri-1" });
    const listed = async () => (await w.t.query(pri.cliList, { api_token: ADA, open: true })).priorities.find((r: any) => r.short_id === "pri-1");
    const events = () => w.t.run((ctx: any) => ctx.db.query("priority_progress").collect());

    // Nothing to measure against yet.
    expect((await set({ progress: 10, confidence: "low", basis: "x" })).error).toContain("set --done-when first");
    // Setting the first done condition resets nothing: no estimate held.
    expect(await set({ done_when: "ten people use the beta weekly" })).toEqual({ short_id: "pri-1", done_when: "ten people use the beta weekly", goal_changed: true });
    for (const [args, says] of [
      [{ progress: 40, basis: "spec agreed" }, "--confidence"],
      [{ progress: 40, confidence: "medium" }, "--basis"],
      [{ progress: 140, confidence: "medium", basis: "x" }, "0 to 100"],
      [{ progress: 40, confidence: "sure", basis: "x" }, "--confidence"],
      [{ progress: 40, confidence: "low", basis: "x".repeat(201) }, "at most 200"],
    ] as const) expect((await set(args)).error).toContain(says);

    const first = await set({ progress: 20.4, confidence: "low", basis: "  research read;\n  nothing built  " });
    expect(first.progress).toMatchObject({ pct: 20, confidence: "low", basis: "research read; nothing built" });
    await set({ progress: 45, confidence: "medium", basis: "prototype in use; rollout left" });
    expect((await listed()).progress).toMatchObject({ pct: 45, confidence: "medium", basis: "prototype in use; rollout left" });
    expect((await listed()).progress_history).toBeUndefined();

    // A rewording of spacing or case, or a new goal brief, is no goal change.
    expect((await set({ done_when: "Ten people  use the beta weekly", goal_brief: "Ten on the beta" })).goal_changed).toBeUndefined();
    expect((await listed()).progress.pct).toBe(45);
    // A real change resets the estimate until the next one.
    expect(await set({ done_when: "three teams use the beta weekly" })).toMatchObject({ goal_changed: true, progress_reset: true });
    expect((await listed()).progress).toBeUndefined();
    const both = await set({ done_when: "three teams use it daily", progress: 30, confidence: "medium", basis: "one team daily" });
    expect([both.goal_changed, both.progress_reset, both.progress.pct]).toEqual([true, undefined, 30]);

    const detail = await show();
    expect(detail.progress.pct).toBe(30);
    expect(detail.progress_history.map((e: any) => (e.kind === "goal" ? `goal:${e.done_when}` : `${e.pct}:${e.basis}`))).toEqual([
      "goal:ten people use the beta weekly",
      "20:research read; nothing built",
      "45:prototype in use; rollout left",
      "goal:three teams use the beta weekly",
      "goal:three teams use it daily",
      "30:one team daily",
    ]);
    // The estimate a goal change came with is after it, whatever the clock.
    expect(detail.progress_history.at(-1).at).toBeGreaterThan(detail.progress_history.at(-2).at);
    // A teammate reads it where they read the done condition.
    expect((await show(BEA)).progress.pct).toBe(30);
    expect((await w.t.mutation(pri.cliSet, { api_token: BEA, short_id: "pri-1", progress: 90, confidence: "high", basis: "x" })).error).toContain("only they can change it");
    // Clearing the done condition is a goal change too.
    await set({ done_when: "" });
    const cleared = (await events()).at(-1);
    expect([cleared.kind, "done_when" in cleared]).toEqual(["goal", false]);
    expect((await events()).every((e: any) => String(e.owner) === String(w.ada))).toBe(true);
  });
});
