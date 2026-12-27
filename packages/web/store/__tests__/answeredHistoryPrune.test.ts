// Each decision feed drops only the rows its own push answers for, and every
// row has a feed that does. An older answer the Answered view read back
// (listAnsweredPage) stays through the viewer's queue feed's next push even
// when the viewer was asked it (in_queue), because the queue sends resolved
// rows for a day only; the older page that brought it drops it once it stops
// coming. An answer past the week that this window did not read back is the
// live team feed's to drop, so the store never keeps it for good.
import { beforeEach, describe, expect, it } from "bun:test";
import { useInboxStore } from "../inboxStore";
import { QUEUE_SYNC, teamFeedAnswersFor } from "../../hooks/useSyncSessionDecisions";
import { olderPageScope } from "../../hooks/useAnsweredHistory";
import { _releaseOlderAnswers, holdAnswersSince, holdOlderAnswers } from "../../lib/decisions/answeredHeld";

const s = () => useInboxStore.getState() as any;
const WS = "team:" + "t".repeat(32);
const DAY = 86_400_000;
const OLD = "o".repeat(32);
const FRESH = "f".repeat(32);
const OPEN = "p".repeat(32);
const now = Date.now();
const old = { _id: OLD, status: "answered", in_queue: true, team_workspace: WS, created_at: now - 31 * DAY, resolved_at: now - 30 * DAY, question: "q", options: [] };

beforeEach(() => {
  useInboxStore.setState({ sessionDecisions: {}, pending: {} } as any);
  _releaseOlderAnswers();
});

const teamSync = { isDelta: true, pruneAbsentScope: (r: any) => teamFeedAnswersFor(r, WS, Date.now()) };

describe("an older answer the viewer was asked", () => {
  it("stays through the queue feed's push, which sends answers for a day only", () => {
    const before = now - 7 * DAY;
    s().syncTable("sessionDecisions", [old], { isDelta: true, pruneAbsentScope: olderPageScope(WS, { at: before, inclusive: false }, { isDone: true, reached: old.resolved_at }) });
    expect(s().sessionDecisions[OLD]).toBeDefined();
    s().syncTable("sessionDecisions", [{ _id: OPEN, status: "pending", in_queue: true, created_at: now, question: "q", options: [] }], QUEUE_SYNC);
    expect(s().sessionDecisions[OLD]).toBeDefined();
  });

  it("goes when the older page that brought it stops sending it", () => {
    const before = now - 7 * DAY;
    const scope = olderPageScope(WS, { at: before, inclusive: false }, { isDone: true, reached: null });
    s().syncTable("sessionDecisions", [old], { isDelta: true, pruneAbsentScope: scope });
    s().syncTable("sessionDecisions", [], { isDelta: true, pruneAbsentScope: scope });
    expect(s().sessionDecisions[OLD]).toBeUndefined();
  });
});

describe("the queue feed still answers for its own", () => {
  it("drops an answer of its day, and one no team feed brought, once it stops sending them", () => {
    const fresh = { _id: FRESH, status: "answered", in_queue: true, team_workspace: WS, created_at: now - DAY, resolved_at: now - 60_000, question: "q", options: [] };
    const personal = { ...old, _id: "x".repeat(32), team_workspace: undefined };
    s().syncTable("sessionDecisions", [fresh, personal], QUEUE_SYNC);
    s().syncTable("sessionDecisions", [], QUEUE_SYNC);
    expect([s().sessionDecisions[FRESH], s().sessionDecisions["x".repeat(32)]]).toEqual([undefined, undefined]);
  });
});

describe("an answer that ages out of the week", () => {
  it("goes at the live team feed's next push when this window did not read it back, whoever was asked it", () => {
    const aged = { ...old, in_queue: false, resolved_at: now - 8 * DAY };
    const asked = { ...old, _id: "a".repeat(32), resolved_at: now - 8 * DAY };
    s().syncTable("sessionDecisions", [aged, asked], { isDelta: true });
    s().syncTable("sessionDecisions", [], QUEUE_SYNC);
    s().syncTable("sessionDecisions", [], teamSync);
    expect([s().sessionDecisions[OLD], s().sessionDecisions["a".repeat(32)]]).toEqual([undefined, undefined]);
  });

  it("stays when this window read it back: the read that brought it answers for it", () => {
    s().syncTable("sessionDecisions", [old], { isDelta: true });
    holdOlderAnswers([OLD]);
    s().syncTable("sessionDecisions", [], teamSync);
    expect(s().sessionDecisions[OLD]).toBeDefined();
  });
});

describe("an answer that ages out while the Answered view stays open", () => {
  it("stays: the walk reads only what came before its start, so the live feed's moving edge leaves it to nobody else", () => {
    const opened = now - 3 * 60 * 60 * 1000;
    const walkStart = opened - 7 * DAY;
    holdAnswersSince(WS, walkStart);
    // Answered an hour after the walk's edge: in the live week when the page opened, past it three hours later.
    const crossing = { ...old, in_queue: false, resolved_at: walkStart + 60 * 60 * 1000 };
    s().syncTable("sessionDecisions", [crossing], { isDelta: true });
    expect(crossing.resolved_at < now - 7 * DAY).toBe(true);
    s().syncTable("sessionDecisions", [], teamSync);
    expect(s().sessionDecisions[OLD]).toBeDefined();
  });

  it("an answer from before the walk's start, which the walk will read, still goes until it does", () => {
    holdAnswersSince(WS, now - 7 * DAY - 60_000);
    s().syncTable("sessionDecisions", [{ ...old, in_queue: false }], { isDelta: true });
    s().syncTable("sessionDecisions", [], teamSync);
    expect(s().sessionDecisions[OLD]).toBeUndefined();
  });
});

describe("teamFeedAnswersFor", () => {
  it("answers for the queue's rows once past the queue's day, never for a row of the queue's day", () => {
    expect(teamFeedAnswersFor({ ...old, resolved_at: now - 2 * DAY } as any, WS, now)).toBe(true);
    expect(teamFeedAnswersFor({ ...old, resolved_at: now - 60_000 } as any, WS, now)).toBe(false);
    expect(teamFeedAnswersFor({ ...old, in_queue: false, resolved_at: now - DAY / 2 } as any, WS, now)).toBe(true);
    expect(teamFeedAnswersFor({ ...old, team_workspace: "team:other" } as any, WS, now)).toBe(false);
  });
});
