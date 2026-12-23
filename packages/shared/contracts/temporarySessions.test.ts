import { describe, expect, test } from "bun:test";
import { createTranslator } from "../i18n/translate";
import { moveWitness, stampWitness, TAIL_MARGIN_MS, TAIL_ROWS, graceLine, heldRev, isPrivateForTemporary, limitLabel, messagesWitness, messageSig, permanentNotice, shortSpanLabel, spanLabel, tailSignature, tailSignatureWithoutReplays, temporaryChipLine, temporaryComposerWords, temporaryDeleteWords, temporaryExpiresAt, temporaryStateLine } from "./temporarySessions";

const t = createTranslator("en");
const MIN = 60_000;
const HOUR = 60 * MIN;
const DAY = 24 * HOUR;

describe("temporary session contract", () => {
  test("a countdown rounds down in every unit, so it never promises more time than is left", () => {
    expect(spanLabel(t, 0)).toBe("less than a minute");
    expect(spanLabel(t, 1)).toBe("less than a minute");
    expect(spanLabel(t, MIN - 1)).toBe("less than a minute");
    expect(spanLabel(t, MIN)).toBe("1 minute");
    expect(spanLabel(t, 61_000)).toBe("1 minute");
    expect(spanLabel(t, 2 * MIN - 1)).toBe("1 minute");
    expect(spanLabel(t, HOUR - 1)).toBe("59 minutes");
    expect(spanLabel(t, HOUR)).toBe("1 hour");
    expect(spanLabel(t, HOUR + 1)).toBe("1 hour");
    expect(spanLabel(t, 2 * HOUR - 1)).toBe("1 hour");
    expect(spanLabel(t, 2 * HOUR)).toBe("2 hours");
    expect(spanLabel(t, DAY - 1)).toBe("23 hours");
    expect(spanLabel(t, DAY)).toBe("1 day");
    expect(spanLabel(t, 3 * DAY + HOUR)).toBe("3 days");
    expect(spanLabel(t, -5)).toBe("less than a minute");
  });

  test("the short countdown of a chip says the same time in the same rounding", () => {
    expect(shortSpanLabel(t, 0)).toBe("<1 min");
    expect(shortSpanLabel(t, MIN - 1)).toBe("<1 min");
    expect(shortSpanLabel(t, 14 * MIN + 59_000)).toBe("14 min");
    expect(shortSpanLabel(t, HOUR - 1)).toBe("59 min");
    expect(shortSpanLabel(t, HOUR)).toBe("1 hr");
    expect(shortSpanLabel(t, DAY - 1)).toBe("23 hr");
    expect(shortSpanLabel(t, DAY)).toBe("1 d");
    expect(shortSpanLabel(t, 3 * DAY + HOUR)).toBe("3 d");
    // Whatever it counts, the chip and the sentence never differ in what they promise.
    for (const ms of [MIN, 14 * MIN + 59_000, HOUR + 1, DAY - 1, 5 * DAY]) {
      const long = spanLabel(t, ms);
      const short = shortSpanLabel(t, ms);
      const n = (x: string) => Number(x.match(/\d+/)?.[0] ?? 0);
      expect(n(short)).toBe(n(long));
    }
  });

  test("the chip line says time left while it counts down and when it is deleted once it expired, and a notice has none", () => {
    expect(temporaryChipLine(t, { phase: "active" }, 14 * MIN + 20_000, 0)).toBe("14 min left");
    expect(temporaryChipLine(t, { phase: "active" }, 3 * HOUR, 0, 4 * HOUR)).toBe("3 hr left");
    expect(temporaryChipLine(t, { phase: "expired", delete_at: 23 * HOUR + 5 * MIN }, 0, 0)).toBe("Deleted in 23 hr");
    expect(temporaryChipLine(t, { phase: "expired", delete_at: 20 * MIN }, 0, 0)).toBe("Deleted in 20 min");
    expect(temporaryChipLine(t, { phase: "permanent" }, 0, 0)).toBeNull();
    // Under the idle limit however far behind the clock is, as the sentence is.
    expect(temporaryChipLine(t, { phase: "active" }, HOUR + 45_000, 0, HOUR)).toBe("1 hr left");
    // Never longer than the sentence's own time: a chip of 22 characters fits a small phone's header at any text size.
    for (const line of [temporaryChipLine(t, { phase: "active" }, 59 * MIN, 0), temporaryChipLine(t, { phase: "expired", delete_at: 23 * HOUR }, 0, 0)]) expect((line ?? "").length).toBeLessThanOrEqual(18);
  });

  test("the switch and the menu row say when the session is deleted, from the person's own limit", () => {
    expect(temporaryDeleteWords(t, HOUR)).toBe("Delete after 1 hour idle");
    expect(temporaryDeleteWords(t, 4 * HOUR)).toBe("Delete after 4 hours idle");
    expect(temporaryDeleteWords(t, 15 * MIN)).toBe("Delete after 15 minutes idle");
    expect(temporaryDeleteWords(t, MIN)).toBe("Delete after 1 minute idle");
    expect(temporaryDeleteWords(t, 7 * DAY)).toBe("Delete after 7 days idle");
    expect(temporaryDeleteWords(t, DAY)).toBe("Delete after 1 day idle");
    // A setting that has not loaded says no number, and one that changed says the new one.
    expect(temporaryDeleteWords(t, undefined)).toBe("Delete after sitting idle");
    expect(temporaryDeleteWords(t, null)).toBe("Delete after sitting idle");
    expect(temporaryDeleteWords(t, HOUR)).not.toBe(temporaryDeleteWords(t, 4 * HOUR));
  });

  test("a session that expired says what sending does, and no other state says it", () => {
    expect(temporaryComposerWords(t, "expired")).toBe("Sending brings it back, still temporary");
    for (const phase of ["active", "permanent", "kept", undefined] as const) expect(temporaryComposerWords(t, phase)).toBeNull();
  });

  test("a limit reads as the person set it", () => {
    expect(limitLabel(t, 15 * MIN)).toBe("15 minutes");
    expect(limitLabel(t, HOUR)).toBe("1 hour");
    expect(limitLabel(t, 4 * HOUR)).toBe("4 hours");
    expect(limitLabel(t, 90 * MIN)).toBe("90 minutes");
    expect(limitLabel(t, 7 * DAY)).toBe("7 days");
  });

  test("an active session expires one idle limit after its last activity, never before it was made", () => {
    expect(temporaryExpiresAt(1000, 500, HOUR)).toBe(1000 + HOUR);
    expect(temporaryExpiresAt(undefined, 500, HOUR)).toBe(500 + HOUR);
    expect(temporaryExpiresAt(100, 500, HOUR)).toBe(500 + HOUR);
  });

  test("the state line counts down to expiry or to deletion, and a notice has none", () => {
    expect(temporaryStateLine(t, { phase: "active" }, 10 * MIN, 0)).toBe("Expires in 10 minutes, deleted a day later");
    expect(temporaryStateLine(t, { phase: "expired", delete_at: 3 * HOUR }, 0, 0)).toBe("Deleted in 3 hours");
    expect(temporaryStateLine(t, { phase: "permanent" }, 0, 0)).toBeNull();
  });

  test("an active countdown never passes the idle limit, even with the clock a minute behind (a message just arrived under the 1-hour default)", () => {
    const sent = 1_000_000;
    // The clock still reads 45s before the message: the expiry is a limit and 45s away, which is over the limit.
    expect(temporaryStateLine(t, { phase: "active" }, sent + HOUR, sent - 45_000)).toBe("Expires in 1 hour, deleted a day later");
    expect(temporaryStateLine(t, { phase: "active" }, sent + HOUR, sent + 30_000)).toBe("Expires in 59 minutes, deleted a day later");
    // The clock ticks every half minute, so it can be 30s behind: that only ever reads short.
    expect(temporaryStateLine(t, { phase: "active" }, sent + 10 * MIN, sent - 25_000)).toBe("Expires in 10 minutes, deleted a day later");
    expect(temporaryStateLine(t, { phase: "active" }, sent + 4 * HOUR, sent - 45_000, 4 * HOUR)).toBe("Expires in 4 hours, deleted a day later");
    expect(temporaryStateLine(t, { phase: "active" }, sent + 4 * HOUR, sent + 60_000, 4 * HOUR)).toBe("Expires in 3 hours, deleted a day later");
  });

  test("the cap is what keeps a short limit from reading over itself: a 15-minute limit with the clock 45s behind says 15 minutes, not 16, and 30s on says 14", () => {
    const sent = 2_000_000;
    expect(temporaryStateLine(t, { phase: "active" }, sent + 15 * MIN, sent - 45_000, 15 * MIN)).toBe("Expires in 15 minutes, deleted a day later");
    expect(temporaryStateLine(t, { phase: "active" }, sent + 15 * MIN, sent + 30_000, 15 * MIN)).toBe("Expires in 14 minutes, deleted a day later");
    expect(temporaryStateLine(t, { phase: "active" }, sent + 15 * MIN, sent + 5 * MIN, 15 * MIN)).toBe("Expires in 10 minutes, deleted a day later");
  });

  test("a fresh deletion reads a day at most, and the last minutes of it round the way a countdown does", () => {
    const now = 5_000_000;
    expect(graceLine(t, now + DAY + 45_000, now)).toBe("Deleted in 1 day");
    expect(graceLine(t, now + DAY - 1, now)).toBe("Deleted in 23 hours");
    expect(graceLine(t, now + 90 * MIN, now)).toBe("Deleted in 1 hour");
    expect(graceLine(t, now + 20 * MIN, now)).toBe("Deleted in 20 minutes");
    expect(temporaryStateLine(t, { phase: "expired", delete_at: now + 2 * DAY }, 0, now)).toBe("Deleted in 1 day");
    expect(graceLine(t, undefined, now)).toBe("Deleted in less than a minute");
  });

  test("only a session the team cannot read is offered Make temporary", () => {
    expect(isPrivateForTemporary({})).toBe(true);
    expect(isPrivateForTemporary({ is_private: true, team_visibility: "private", team_id: "t1" })).toBe(true);
    expect(isPrivateForTemporary({ is_private: false, team_id: "t1" })).toBe(false);
    expect(isPrivateForTemporary({ is_private: true, team_visibility: "summary", team_id: "t1" })).toBe(false);
    expect(isPrivateForTemporary({ team_visibility: "full" })).toBe(false);
    expect(isPrivateForTemporary({ is_private: false })).toBe(true);
    expect(isPrivateForTemporary(undefined)).toBe(false);
  });

  test("each reason a session turned ordinary has its own line, and an unknown one a generic line", () => {
    const reasons = ["subagent", "child_session", "fork", "task", "plan", "doc", "decision", "page", "share", "commit", "kept"];
    const lines = reasons.map((r) => permanentNotice(t, r));
    expect(new Set(lines).size).toBe(reasons.length);
    for (const line of lines) expect(line).toStartWith("Kept: ");
    expect(permanentNotice(t, "something-new")).toBe("Kept: something outside it now points at it, so it no longer expires.");
    expect(permanentNotice(t, undefined)).toBe(permanentNotice(t, "something-new"));
    // The person's own Keep is not something that points at the session.
    expect(permanentNotice(t, "kept")).toBe("Kept: you chose to keep it, so it no longer expires.");
  });
});

describe("the revision a press names", () => {
  test("the larger of the row's and the one the last answer carried, whichever holds it", () => {
    expect(heldRev({ rev: 4 }, 9)).toBe(9);
    expect(heldRev({ rev: 9 }, 4)).toBe(9);
    expect(heldRev({ rev: 4 }, undefined)).toBe(4);
    expect(heldRev(undefined, 6)).toBe(6);
    expect(heldRev({}, undefined)).toBeNull();
    expect(heldRev(null, undefined)).toBeNull();
  });
});

describe("the tail signature", () => {
  const msg = (id: string, timestamp: number, over: Record<string, unknown> = {}) => ({ _id: id, timestamp, content: "text", ...over });
  const T = 1_000_000;

  test("signs what grows under an id: text, thinking, each tool input and result, and their counts", () => {
    const base = msg("a", T, { thinking: "hm", tool_calls: [{ input: "{}" }], tool_results: [{ content: "ok" }] });
    const sig = (m: object) => messageSig(m);
    expect(sig({ ...base, content: "text!" })).not.toBe(sig(base));
    expect(sig({ ...base, thinking: "hmm" })).not.toBe(sig(base));
    expect(sig({ ...base, tool_calls: [{ input: "{ }" }] })).not.toBe(sig(base));
    expect(sig({ ...base, tool_results: [{ content: "okay" }] })).not.toBe(sig(base));
    expect(sig({ ...base, tool_results: [{ content: "ok" }, { content: "" }] })).not.toBe(sig(base));
    expect(sig({ ...base })).toBe(sig(base));
  });

  test("covers the messages within the margin of the newest and no others, whatever order they are given in", () => {
    const rows = [msg("a", T - TAIL_MARGIN_MS - 1), msg("b", T - TAIL_MARGIN_MS), msg("c", T)];
    expect(tailSignature(rows)).toBe(tailSignature([...rows].reverse()));
    expect(tailSignature(rows)).toBe(tailSignature([msg("zz", T - TAIL_MARGIN_MS - 1, { content: "other" }), ...rows.slice(1)]));
    expect(tailSignature(rows)).not.toBe(tailSignature([rows[0], msg("b", T - TAIL_MARGIN_MS, { content: "edited" }), rows[2]]));
    expect(tailSignature(rows)).not.toBe(tailSignature(rows.slice(1, 2).concat(rows[2], msg("d", T + 1))));
    expect(tailSignature([])).toBe(tailSignature([]));
    expect(tailSignature([])).not.toBe(tailSignature([msg("a", T)]));
  });

  // The server reads its rows newest first and the window holds them oldest first: rows that share a timestamp come in opposite orders,
  // and only their ids can settle which is first, or the two sides never sign the same tail.
  test("rows that share a timestamp are signed in the same order whichever order they are given in", () => {
    const rows = [msg("a", T), msg("b", T), msg("c", T), msg("d", T - 5)];
    const orders = [rows, [...rows].reverse(), [rows[2], rows[0], rows[3], rows[1]], [rows[1], rows[3], rows[2], rows[0]]];
    for (const order of orders) expect(tailSignature(order)).toBe(tailSignature(rows));
    // ...and the order is part of what is signed: two rows that swapped ids are not the same tail.
    expect(tailSignature([msg("a", T, { content: "x" }), msg("b", T, { content: "yy" })])).not.toBe(tailSignature([msg("a", T, { content: "yy" }), msg("b", T, { content: "x" })]));
  });

  test("reads at most TAIL_ROWS messages and cuts between timestamps, never through a group that shares one", () => {
    const many = Array.from({ length: TAIL_ROWS + 5 }, (_, i) => msg(`m${i}`, T - (TAIL_ROWS + 5 - i)));
    // The oldest five are outside the cut: editing them changes nothing, editing the sixth does.
    const edit = (i: number) => many.map((m, j) => (j === i ? { ...m, content: "edited" } : m));
    expect(tailSignature(edit(0))).toBe(tailSignature(many));
    expect(tailSignature(edit(5))).not.toBe(tailSignature(many));
    // Rows that tie at the cut leave together: the same group on both sides whichever of them a reader happened to take.
    const tied = Array.from({ length: TAIL_ROWS + 1 }, (_, i) => msg(`t${i}`, i < 2 ? T - 100 : T - 100 + i));
    const names = (rows: ReturnType<typeof msg>[]) => tailSignature(rows);
    expect(names(tied)).toBe(names([...tied].reverse()));
    expect(names(tied)).toBe(names(tied.map((m) => (m._id === "t0" || m._id === "t1" ? { ...m, content: "edited" } : m))));
  });

  test("a window names its tail only when it holds all of it: every message, one beyond the margin, or more than a tail reads", () => {
    const row = { count: 3, revision: 1 };
    const three = [msg("a", T - 3), msg("b", T - 2), msg("c", T - 1)];
    expect(messagesWitness(row, three).tail).toBe(tailSignature(three));
    expect(messagesWitness(row, three.slice(1)).tail).toBeNull();
    expect(messagesWitness(row, []).tail).toBeNull();
    expect(messagesWitness({ count: 0, revision: 0 }, []).tail).toBe(tailSignature([]));
    const beyond = [msg("old", T - TAIL_MARGIN_MS - 5), msg("b", T - 2), msg("c", T - 1)];
    expect(messagesWitness({ count: 90, revision: 0 }, beyond).tail).toBe(tailSignature(beyond));
    const many = Array.from({ length: TAIL_ROWS + 1 }, (_, i) => msg(`m${i}`, T - i));
    expect(messagesWitness({ count: 900, revision: 0 }, many).tail).toBe(tailSignature(many));
    expect(messagesWitness({ count: 900, revision: 0 }, many.slice(1)).tail).toBeNull();
    expect(messagesWitness(null, three)).toEqual({ messages: null, transcript: null, tail: null });
  });

  test("a message the window wrote and the server has not echoed is not part of what it saw", () => {
    const row = { count: 2, revision: 0 };
    const held = [msg("a", T - 3), msg("b", T - 2)];
    const withUnsent = [...held, msg("mine", T, { _isOptimistic: true }), msg("queued", T, { _isQueued: true }), msg("failed", T, { _isFailed: true })];
    expect(messagesWitness(row, withUnsent)).toEqual(messagesWitness(row, held));
  });
});

describe("the count and revision a window's messages were last in step with", () => {
  const T = 1_000_000;
  const msg = (id: string, timestamp: number) => ({ _id: id, timestamp, content: "text" });
  const answer = (count: number, revision = 0) => ({ message_count: count, transcript_revision: revision });

  test("a read stamps what its own answer carried, and an answer with no count leaves the window with none", () => {
    expect(stampWitness(answer(4, 2), 4)).toEqual({ count: 4, revision: 2, held: 4 });
    expect(stampWitness({ message_count: 4 }, 4)).toBeUndefined();
    expect(stampWitness(null, 4)).toBeUndefined();
    expect(stampWitness(undefined, 4)).toBeUndefined();
  });

  test("a later read moves it only when the window grew by as many rows as the count did, at one revision", () => {
    const at = stampWitness(answer(2), 2);
    expect(moveWitness(at, answer(4), 4)).toEqual({ count: 4, revision: 0, held: 4 });
    // Two messages came and the window got none of them (they landed below the newest row it holds): it stays where it was.
    expect(moveWitness(at, answer(4), 2)).toBe(at);
    expect(moveWitness(at, answer(4), 3)).toBe(at);
    // The revision moved (a removal): the rows it holds are not in step with anything newer.
    expect(moveWitness(at, answer(4, 1), 4)).toBe(at);
    // An answer older than the witness, one without a count, and a window that has none.
    const later = stampWitness(answer(4), 4);
    expect(moveWitness(later, answer(2), 4)).toBe(later);
    expect(moveWitness(at, {}, 4)).toBe(at);
    expect(moveWitness(undefined, answer(4), 4)).toBeUndefined();
  });

  test("a press on a window with no witness names nothing, and one with a witness names it and not the live count", () => {
    const three = [msg("a", T - 3), msg("b", T - 2), msg("c", T - 1)];
    expect(messagesWitness(undefined, three)).toEqual({ messages: null, transcript: null, tail: null });
    expect(messagesWitness({ count: 3, revision: 5 }, three)).toEqual({ messages: 3, transcript: 5, tail: tailSignature(three) });
  });
});

describe("a batch sent twice with no uuids", () => {
  const T = 1_000_000;
  const row = (id: string, creation: number, over: Record<string, unknown> = {}) => ({ _id: id, _creationTime: creation, timestamp: T, role: "assistant", content: "one", ...over });

  test("the signature without replays is the one of the window that kept the first row of each, whichever order the rows come in", () => {
    const first = row("a", 1);
    const again = row("b", 2);
    const other = row("c", 3, { timestamp: T + 10, content: "two" });
    const window = tailSignature([first, other]);
    expect(tailSignatureWithoutReplays([first, again, other])).toBe(window);
    expect(tailSignatureWithoutReplays([other, again, first])).toBe(window);
    expect(tailSignature([first, again, other])).not.toBe(window);
  });

  test("rows with a uuid are never taken for replays of each other, and a row that differs in any field is its own", () => {
    const a = row("a", 1, { message_uuid: "u1" });
    const b = row("b", 2, { message_uuid: "u2" });
    expect(tailSignatureWithoutReplays([a, b])).toBe(tailSignature([a, b]));
    const c = row("c", 3);
    const d = row("d", 4, { thinking: "hm" });
    expect(tailSignatureWithoutReplays([c, d])).toBe(tailSignature([c, d]));
  });

  test("a window that dropped rows from its last full read can still hold the whole session", () => {
    const rows = [{ _id: "a", timestamp: T, content: "one" }, { _id: "c", timestamp: T + 10, content: "two" }];
    expect(messagesWitness({ count: 3, revision: 0 }, rows).tail).toBeNull();
    expect(messagesWitness({ count: 3, revision: 0 }, rows, 1).tail).toBe(tailSignature(rows));
  });
});
