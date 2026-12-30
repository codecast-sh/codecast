import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import type { InboxSession } from "../../../store/inboxStore";
import type { TaskRow } from "../../triggerTasks";
import { killReviewIn, killReviewOf } from "../killReview";
import { assertGlance } from "./glance";

// One Kill, one rule: the card menu, a selection and the palette all ask
// this before killing, and end at once only when nothing is lost.
const s = (id: string, extra: Partial<InboxSession> = {}) => ({ _id: id, title: `Row ${id}`, is_idle: true, has_pending: false, ...extra }) as InboxSession;
const armed = (id: string, conv: string) => ({ _id: id, title: `Check ${id}`, prompt: "p", status: "scheduled", schedule_type: "once", originating_conversation_id: conv }) as TaskRow;

describe("killReviewOf", () => {
  test("an idle lead asks before stopping an active worker", () => {
    const worker = s("b", { parent_conversation_id: "a", is_idle: false });
    const review = killReviewOf([s("a")], [], Date.now(), { b: worker });
    expect(review?.rows.find(r => r.k === "Working")?.list).toEqual(["Row b"]);
  });
  test("an idle session with nothing armed or queued ends at once", () => {
    expect(killReviewOf([s("a")], [armed("t", "other")])).toBeNull();
  });

  test("an armed trigger asks first and names it", () => {
    const l = killReviewOf([s("a")], [armed("t", "a")])!;
    expect(l.name).toBe("Finish session?");
    expect(l.subject).toBe("Row a");
    expect(l.rows.find((r) => r.k === "Triggers")).toMatchObject({ v: "1 trigger canceled", list: ["Check t"] });
    assertGlance(l);
  });

  test("a persistent anchor keeps its triggers and queue on a kill, so only a cut-off turn asks", () => {
    expect(killReviewOf([s("a", { persistent: true, has_pending: true })], [armed("t", "a")])).toBeNull();
    expect(killReviewOf([s("a", { persistent: true, is_idle: false })], [])?.rows.find((r) => r.k === "Working")?.list).toEqual(["Row a"]);
  });

  test("a role's own session never asks here: its kill opens the retire question instead", () => {
    expect(killReviewOf([s("a", { standing_role_id: "r1", is_idle: false, has_pending: true })], [armed("t", "a")])).toBeNull();
    const l = killReviewOf([s("a", { standing_role_id: "r1" }), s("b", { has_pending: true }), s("c")], [armed("t", "a")])!;
    expect(l.name).toBe("Finish 2 sessions?");
    // Nothing armed to cancel: no Triggers row at all, rather than a bare "Canceled".
    expect(l.rows.find((r) => r.k === "Triggers")).toBeUndefined();
  });

  // Any reason a Close would set it aside (shared closeInFlightReason) is
  // something a Kill cuts off, and the review names it.
  test("whatever it has in flight asks first, named as what the kill cuts off", () => {
    const now = 1_800_000_000_000;
    const lost = (extra: Partial<InboxSession>) => killReviewOf([s("a", extra)], [], now)?.rows.find((r) => r.k === "Lost")?.v;
    expect(lost({ awaiting_input: true } as any)).toBe("Questions waiting on you");
    expect(lost({ loop_state: { status: "waiting", wakeup_at: now + 60_000, event_at: now - 1000 } } as any)).toBe("Running /loops");
    expect(lost({ workflow_run_id: "w1", workflow_run_status: "running", workflow_run_kind: "workflow" } as any)).toBe("Workflow runs");
    expect(lost({ subagent_slot: "queued" } as any)).toBe("Workers waiting to start");
    expect(lost({ is_idle: false })).toBe("Unfinished turns");
    const two = killReviewOf([s("a", { is_idle: false }), s("b", { awaiting_input: true } as any)], [], now)!;
    expect(two.rows.find((r) => r.k === "Working")?.list).toEqual(["Row a", "Row b"]);
    expect(two.rows.find((r) => r.k === "Lost")?.v).toBe("Unfinished turns · Questions waiting on you");
    assertGlance(two);
  });

  test("unsent messages ask first", () => {
    const l = killReviewOf([s("a", { has_pending: true })], [])!;
    expect(l.rows.find((r) => r.k === "Unsent")?.v).toBe("Messages dropped");
    assertGlance(l);
  });

  test("the palette's Kill and the menu's Kill both ask through it", () => {
    const read = (rel: string) => readFileSync(join(import.meta.dir, "..", "..", rel), "utf8");
    const palette = read("CommandPalette.tsx");
    const branch = palette.slice(palette.indexOf('actionKey === "session_kill"'), palette.indexOf("killManyWithNotice(ids);", palette.indexOf('actionKey === "session_kill"')));
    expect(branch).toContain("killReviewIn(");
    expect(read("BulkMoveSessions.tsx")).toContain("killReviewIn(");
  });

  test("a message just sent asks first, before its row says it is queued", () => {
    const sent = (timestamp: number, extra = {}) => ({ _id: "m1", content: "one more thing", timestamp, ...extra });
    const st = (id: string, m: object) => ({ sessions: { a: s("a"), w: s("w", { parent_conversation_id: "a" }) }, pendingMessages: { [id]: [m] } });
    const unsent = (id: string, m: object) => killReviewIn(st(id, m), [s("a")])?.rows.find((r) => r.k === "Unsent")?.v;
    expect(unsent("a", sent(Date.now()))).toBe("Dropped in 1 session");
    // One on its way to a worker the stop takes along counts too.
    expect(unsent("w", sent(Date.now()))).toBe("Dropped in 1 session");
    // Landed, failed, or a copy another window left behind long ago: nothing is lost.
    expect(unsent("a", sent(Date.now(), { _isSettled: true }))).toBeUndefined();
    expect(unsent("a", sent(Date.now(), { _isFailed: true }))).toBeUndefined();
    expect(unsent("a", sent(Date.now() - 24 * 3_600_000))).toBeUndefined();
  });

  test("the server's word on a session replaces its thin row, workers included", () => {
    const loss = (id: string, extra = {}) => ({ _id: id, title: `Row ${id}`, reason: null, queued: false, ...extra });
    const review = (losses: any) => killReviewOf([s("a")], [], Date.now(), {}, { losses: { a: losses } });
    expect(review([loss("a")])).toBeNull();
    expect(review([loss("a", { reason: "live", queued: true })])?.rows.map((r) => r.k)).toEqual(["Working", "Lost", "Unsent", "To undo"]);
    const l = review([loss("a"), loss("w", { reason: "awaiting" })])!;
    expect(l.name).toBe("Finish 2 sessions?");
    expect(l.rows.find((r) => r.k === "Working")?.list).toEqual(["Row w"]);
    // A worker the server says stays up is not counted from this window's rows.
    expect(killReviewOf([s("a")], [], Date.now(), { w: s("w", { parent_conversation_id: "a", is_idle: false }) }, { losses: { a: [loss("a")] } })).toBeNull();
    assertGlance(l);
  });

  test("a session the server could not vouch for asks first", () => {
    const l = killReviewOf([s("a")], [], Date.now(), {}, { losses: { a: null } })!;
    expect(l.rows.find((r) => r.k === "Not checked")?.v).toBe("May still be working");
    assertGlance(l);
  });

  test("a session mid-turn asks first, for a selection too", () => {
    const l = killReviewOf([s("a", { is_idle: false }), s("b")], [])!;
    expect(l.name).toBe("Finish 2 sessions?");
    expect(l.rows.find((r) => r.k === "Working")?.list).toEqual(["Row a"]);
    assertGlance(l);
  });
});
