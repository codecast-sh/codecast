// What holds a pull request's merge, and the review each way in opens.
// Run: cd packages/web && bun test lib/prMerge.test.ts
import { expect, test } from "bun:test";
import { changeAnswer, checkingRun } from "../test-helpers/codeChanges";
import { maybeHeld, mergeCardOf, mergeReview, mergeStands, type MergePull } from "./prMerge";

const pr = (over: Partial<MergePull> = {}): MergePull => ({ _id: "p1", repository: "acme/app", number: 12, title: "Say why", state: "open", base_ref: "main", head_ref: "say-why", head_sha: "ddddddd4444", checks_state: "success", mergeable_state: "clean", ...over });
const how = { method: "squash" as const, deleteBranch: true, access: null };

test("GitHub is asked only about an open pull request its row says may be held", () => {
  expect(maybeHeld(pr())).toBe(false);
  expect([pr({ mergeable_state: "blocked" }), pr({ behind_by: 2 })].map(maybeHeld)).toEqual([true, true]);
  expect([pr({ mergeable_state: "blocked", state: "closed" }), pr({ mergeable_state: "blocked", draft: true })].map(maybeHeld)).toEqual([false, false]);
});

test("the row says what holds it until GitHub's own answer for this account does", () => {
  const held = pr({ mergeable_state: "blocked" });
  expect(mergeStands(pr(), null)).toMatchObject({ blocked: false, reason: null, canBypass: false });
  expect(mergeStands(held, null)).toMatchObject({ blocked: true, reason: "Blocked", canBypass: false });
  expect(mergeStands(held, { held: false, can_bypass: false, merge_state: "CLEAN" }).blocked).toBe(false);
  expect(mergeStands(held, { held: true, can_bypass: true, merge_state: "BLOCKED" }).canBypass).toBe(true);
  expect(mergeStands(pr({ checks_state: "pending" }), null)).toMatchObject({ blocked: false, reason: "Checks are still running" });
});

test("a merge past protection says what it skips and whose name it goes out under", () => {
  const l = mergeReview("bypass", pr({ mergeable_state: "blocked" }), { ...how, access: { held: true, can_bypass: true, merge_state: "BEHIND", as: "viewer" } });
  expect(l.rows).toContainEqual({ k: "Skips", v: "Up-to-date branch rule", tone: "warn" });
  expect(l.rows).toContainEqual({ k: "As", v: "viewer" });
  expect(mergeReview("merge", pr(), how).confirm).toBe("Merge into main");
});

test("a merge its change's Ship card holds is blocked and leads there, however it goes in; updating the branch is not", () => {
  const run = checkingRun("r1", { status: "paused", gate_decision_id: "d1", gate_decision_status: "pending" });
  const ask = { _id: "d1", short_id: "sd-9", question: "Ship it?", status: "pending", options: [{ label: "Ship" }], asked_user_ids: [], created_at: 1 };
  const card = mergeCardOf(changeAnswer(1, { runs: [run], decision: ask }))!;
  expect(card).toEqual({ href: "/decisions/sd-9", question: "Ship it?", ships: true });
  const opened: string[] = [];
  const open = (c: { href: string }) => { opened.push(c.href); };
  for (const press of ["merge", "bypass", "auto"] as const) {
    const l = mergeReview(press, pr(), { ...how, card, open });
    expect(l.blocked).toBe("Waits on its card");
    l.rows[0]!.act!.press();
  }
  expect(opened).toEqual(["/decisions/sd-9", "/decisions/sd-9", "/decisions/sd-9"]);
  expect(mergeReview("update", pr(), { ...how, card, open }).blocked).toBeUndefined();
});

test("a card is named only while its run waits at it, asks to ship, and is the reader's to open", () => {
  const run = (over = {}) => checkingRun("r1", { status: "paused", gate_decision_id: "d1", gate_decision_status: "pending", ...over });
  const of = (r: ReturnType<typeof run>, decision: any = null) => mergeCardOf(changeAnswer(1, { runs: [r], decision }));
  expect(of(run())).toEqual({ href: "/decisions/d1", question: null, ships: false });
  expect(of(run({ gate_decision_status: "checking" }))?.href).toBe("/decisions/d1");
  expect([of(run({ gate_decision_status: "answered" })), of(run({ status: "running" })), of(run(), { private: true })]).toEqual([null, null, null]);
  expect(mergeReview("merge", pr(), { ...how, card: of(run()), open: () => {} }).blocked).toBeUndefined();
});
