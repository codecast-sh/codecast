import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { foldHostedRetries, hostedStopsSig, lastAskOf, NOTICE_DOT, noticeMove, noticeWords, splitHostedStops, withoutPlanOffer, type RetryFoldRow } from "./hostedNotice";

const ask = (id: string, text = "keep basil alive on a windowsill?"): RetryFoldRow => ({ _id: id, role: "user", content: text, person: true });
const fail = (id: string): RetryFoldRow => ({ _id: id, role: "assistant", subtype: "notice:error", content: "I can't reach my thinking service.", message_uuid: `notice:${id}` });
const reply = (id: string): RetryFoldRow => ({ _id: id, role: "assistant", content: "Water it when the top inch is dry." });

describe("foldHostedRetries", () => {
  test("Try again folds the first notice and the repeated ask, and counts two attempts", () => {
    // The rows conversation jx7bj3h5 stored: ask, notice, the same ask (a new
    // client id), notice. Both notices used to show.
    const { hidden, attempts } = foldHostedRetries([ask("u1"), fail("n1"), ask("u2"), fail("n2")]);
    expect([...hidden].sort()).toEqual(["n1", "u2"]);
    expect(attempts.get("n2")).toBe(2);
  });

  test("two notices in a row (the engine retried) show as one", () => {
    const { hidden, attempts } = foldHostedRetries([ask("u1"), fail("n1"), fail("n2")]);
    expect([...hidden]).toEqual(["n1"]);
    expect(attempts.get("n2")).toBe(2);
  });

  test("a retry that succeeds leaves the ask and the reply", () => {
    const { hidden } = foldHostedRetries([ask("u1"), fail("n1"), ask("u2"), reply("a1")]);
    expect([...hidden].sort()).toEqual(["n1", "u2"]);
  });

  test("a different request after a stop starts a new turn", () => {
    const { hidden, attempts } = foldHostedRetries([ask("u1"), fail("n1"), ask("u2", "something else"), fail("n2")]);
    expect(hidden.size).toBe(0);
    expect(attempts.get("n2")).toBe(1);
  });

  test("rows that are not the person's words are passed over", () => {
    const tool: RetryFoldRow = { _id: "t1", role: "user", content: "keep basil alive on a windowsill?", person: false };
    const { hidden } = foldHostedRetries([ask("u1"), fail("n1"), tool, ask("u2"), fail("n2")]);
    expect([...hidden].sort()).toEqual(["n1", "u2"]);
  });
});

describe("hosted stops in the inbox", () => {
  const notice = { role: "assistant", subtype: "notice:error", content: "Something went wrong on my side.", message_uuid: "notice:t1" };
  const answer = { role: "assistant", content: "Water it when the top inch is dry." };
  const own = { role: "user", content: "keep basil alive?" };

  test("reuses unchanged inputs and invalidates for either store collection", () => {
    let reads = 0;
    const row = { agent_type: "codecast" };
    const sessions = { get a() { reads++; return row; } };
    const messages = { a: [notice] };
    expect(hostedStopsSig(sessions, messages)).toBe("a:error,");
    expect(hostedStopsSig(sessions, messages)).toBe("a:error,");
    expect(reads).toBe(1);
    expect(hostedStopsSig(sessions, { a: [answer] })).toBe("");
    expect(reads).toBe(1);
    expect(hostedStopsSig({ a: { ...row, hosted_stop: null } }, messages)).toBe("");
    expect(hostedStopsSig(sessions, messages)).toBe("a:error,");
  });

  test("a hosted conversation that ended on a notice files as stopped, any other row as an ask", () => {
    const rows = [{ _id: "a", agent_type: "codecast" }, { _id: "b", agent_type: "codecast" }, { _id: "c", agent_type: "claude_code" }];
    const messages: Record<string, any[]> = { a: [own, notice], b: [own, answer], c: [own, notice] };
    const { asks, stopped } = splitHostedStops(rows, (id) => messages[id]);
    expect(stopped.map((r) => r._id)).toEqual(["a"]);
    expect(asks.map((r) => r._id)).toEqual(["b", "c"]);
    expect(hostedStopsSig({ a: rows[0], b: rows[1], c: rows[2] }, messages)).toBe("a:error,");
  });

  // In the live store only a few hosted transcripts are loaded, so a stop
  // read from messages filed a failed row as the person's move until it was
  // opened, then moved it. The engine's stamp on the row decides.
  test("the row's own stop stamp decides without the transcript, and a cleared stamp beats an old notice", () => {
    const rows = [
      { _id: "a", agent_type: "codecast", hosted_stop: "error" },
      { _id: "b", agent_type: "codecast", hosted_stop: null },
      { _id: "c", agent_type: "codecast" },
    ];
    const messages: Record<string, any[]> = { b: [own, notice], c: [own, notice] };
    const { asks, stopped } = splitHostedStops(rows, (id) => messages[id]);
    expect(stopped.map((r) => r._id)).toEqual(["a", "c"]);
    expect(asks.map((r) => r._id)).toEqual(["b"]);
  });

  test("Try again sends the person's last own words, past approval answers and system rows", () => {
    expect(lastAskOf([own, notice, { role: "user", content: "Approve" }, { role: "user", content: "<system>wake</system>" }])).toBe("keep basil alive?");
    expect(lastAskOf([])).toBeUndefined();
  });
});

describe("noticeMove", () => {
  // One rule for the web's notice and bulk retry and the phone's notice.
  test("a failed turn sends the last ask again; without one there is nothing to offer", () => {
    expect(noticeMove("error", "find a plumber", false)).toEqual({ label: "Try again", busy: "Trying again…", send: "find a plumber" });
    expect(noticeMove("unavailable", "find a plumber", false)?.label).toBe("Try now");
    expect(noticeMove("error", undefined, true)).toBeNull();
  });

  test("a paused turn keeps going, a spent month opens Plan only while plans can be bought", () => {
    expect(noticeMove("time", undefined, false)).toEqual({ label: "Keep going", busy: "Going on…", send: "Keep going" });
    expect(noticeMove("budget", "x", true)).toEqual({ label: "Open Plan", opensPlan: true });
    expect(noticeMove("budget", "x", false)).toBeNull();
    expect(noticeMove("safety", "x", true)).toBeNull();
  });

  test("a Free gate stop: verify's move is its code field, a limit opens Plan only while plans can be bought", () => {
    expect(noticeMove("verify", "x", true)).toBeNull();
    expect(noticeMove("limit", "x", true)).toEqual({ label: "Open Plan", opensPlan: true });
    expect(noticeMove("limit", "x", false)).toBeNull();
    // Nobody in the team can lift a vendor stop, so it offers nothing to press.
    expect(noticeMove("vendor", "x", true)).toBeNull();
  });

  test("the web's dot classes follow the shared tone", () => {
    expect(NOTICE_DOT).toEqual({ error: "bg-sol-red/70", unavailable: "bg-sol-yellow", budget: "bg-sol-orange", time: "bg-sol-blue/70", safety: "bg-sol-red/70", verify: "bg-sol-blue/70", limit: "bg-sol-orange", vendor: "bg-sol-orange" });
  });

  test("a stop moved past drops the invitation to try again", () => {
    expect(noticeWords("I stopped here. You can ask me to try again.", 0, true)).toBe("I stopped here.");
  });
});

describe("withoutPlanOffer", () => {
  const used = "You've used all of this month's allowance, so I can't work on this yet.";

  test("drops the way to pay or ask, and keeps why it stopped and when it goes on", () => {
    const starts = `${used} It starts fresh on January 1.`;
    expect(withoutPlanOffer(`${used} You can move to a bigger plan or add extra credit from Plan, or it starts fresh on January 1.`)).toBe(starts);
    expect(withoutPlanOffer(`${used} It starts fresh on January 1, or write to us for more.`)).toBe(starts);
    expect(withoutPlanOffer("Free requests are paused until January 1. You can move to a paid plan from Plan to keep going.")).toBe("Free requests are paused until January 1.");
  });

  test("an address with its Free plan on another account still says how to go on", () => {
    const stopped = "This email address already has a Free plan on another Codecast account, so I can't work on this here.";
    const closed = `${stopped} Sign in with that account to keep going.`;
    expect(withoutPlanOffer(`${stopped} You can move to a paid plan from Plan to keep going.`)).toBe(closed);
    expect(withoutPlanOffer(closed)).toBe(closed);
  });

  test("leaves a notice with no offer alone", () => {
    const words = "I stopped here because this request reached the most I spend on one go. Tell me to keep going and I'll continue.";
    expect(withoutPlanOffer(words)).toBe(words);
  });

  test("the engine still writes the sentences it looks for", () => {
    const engine = readFileSync(new URL("../../convex/convex/assistant/turns.ts", import.meta.url), "utf8");
    expect(engine).toContain("You can ${offers} from Plan, or it starts fresh on");
    expect(engine).toContain(" You can move to a paid plan from Plan to keep going.");
    expect(engine).toContain(", or write to us for more.");
    expect(engine).toContain("already has a Free plan on another Codecast account, so I can't work on this here.${planOffer || \" Sign in with that account to keep going.\"}");
  });
});
