import { describe, expect, test } from "bun:test";
import { buildFollowThrough, likelyTaskForItem, placeLine, placeOf, splitAsk, standingOf, stillAllocating, sweepCallNumbers, taskForItem, type CallPriorityRow } from "../followThrough";

describe("followThrough", () => {
  test("only the same words count an ask as filed; a reworded title is a guess", () => {
    const desk = { title: "Meet Cam this afternoon to align on how the desk should be used" };
    const signing = { title: "Fix the mobile build signing today" };
    const pricing = { title: "Redesign the pricing page for teams" };
    const tasks = [desk, signing, pricing, { title: "Check the inbound sign-up thread that went badly" }];
    const reworded = "Jason: Catch up with Cam this afternoon on what he is working on and align on how the desk can and should be used";
    expect(taskForItem(reworded, tasks)).toBeUndefined();
    expect(likelyTaskForItem(reworded, tasks)).toBe(desk);
    // The reviewer's near misses never count as filed, whatever the guess says.
    expect(taskForItem("Ship the mobile build today", tasks)).toBeUndefined();
    expect(taskForItem("Update the pricing page copy for teams", tasks)).toBeUndefined();
    expect(likelyTaskForItem("Ship the mobile build", tasks)).toBeUndefined();
    expect(likelyTaskForItem("Ashot: Check on the handoff/clipboard issue he said he would look into", tasks)).toBeUndefined();
  });

  test("a task made from the item on the call page matches it word for word", () => {
    const made = { title: "Samvit: Look into the Meta account." };
    expect(taskForItem("Samvit: Look into the Meta account", [made])).toBe(made);
  });

  test("splits who an action item was asked of, only when it names someone on the call", () => {
    const names = ["Samvit Ramadurgam", "Cam"];
    expect(splitAsk("Samvit Ramadurgam: Look into the Meta account", names)).toEqual({ who: "Samvit Ramadurgam", text: "Look into the Meta account" });
    expect(splitAsk("Samvit: Look into it", names)).toEqual({ who: "Samvit", text: "Look into it" });
    expect(splitAsk("Note: the pricing page is wrong", names)).toEqual({ text: "Note: the pricing page is wrong" });
    expect(splitAsk("Ship it")).toEqual({ text: "Ship it" });
  });

  test("sweep doc titles name their calls", () => {
    expect(sweepCallNumbers("Call ideas sweep, cl-176 to cl-180 (2026-10-27 and 28)")).toEqual([176, 177, 178, 179, 180]);
    expect(sweepCallNumbers("Call ideas sweep, cl-171, plus cl-170 listener tasks").sort()).toEqual([170, 171]);
    expect(sweepCallNumbers("Nightly sweep cl-3")).toEqual([]);
    expect(sweepCallNumbers("Call ideas sweep, cl-1 to cl-999999999")).toEqual([1, 999999999]);
  });

  test("stages: unfiled ask, filed, working, deciding, done", () => {
    const call = { _id: "c1", short_id: "cl-9", participants: [{ name: "Jo" }, { name: "Al" }], action_items: ["Jo: write the launch post", "Al: fix the funnel stages nesting"] };
    const tasks = [
      { _id: "t1", from_call: "c1", title: "Fix the funnel: stages are not nested", status: "open", created_from_conversation: "s0", conversation_ids: ["s0"] },
      { _id: "t2", from_call: "c1", title: "Revenue map", status: "open", conversation_ids: ["s1"] },
      { _id: "t3", from_call: "c1", title: "Confidence score", status: "in_review" },
      { _id: "t4", from_call: "c1", title: "Settle up", status: "done" },
    ];
    const decisions = [{ task_id: "t3", status: "pending", short_id: "sd-1" }];
    const [fc] = buildFollowThrough([call], tasks, decisions, [{ _id: "d1", title: "Call ideas sweep, cl-8 to cl-9" }]);
    expect(fc.items.map((i) => [i.title, i.stage])).toEqual([
      ["Fix the funnel: stages are not nested", "filed"],
      ["Revenue map", "working"],
      ["Confidence score", "deciding"],
      ["Settle up", "done"],
      ["write the launch post", "unfiled"],
      ["fix the funnel stages nesting", "guessed"],
    ]);
    expect(fc.items[4].askedOf).toBe("Jo");
    expect(fc.items[5].guess._id).toBe("t1");
    expect(fc.sweepDocs.map((d) => d._id)).toEqual(["d1"]);
  });

  describe("what each call became on whose priorities list", () => {
    const call = {
      _id: "c1", short_id: "cl-9", status: "ended", summary_status: "done", summary: "talked", ended_at: 1_000, summary_at: 1_100,
      participants: [{ id: "u-jason", name: "Jason Benn" }, { id: "u-cam", name: "Cam" }, { id: "u-sam", name: "Samvit" }, { id: "guest-1", name: "Guest" }],
      action_items: ["Jason: ship the calls board", "Cam: pass the securities exam", "Samvit: take on paid ads"],
    };
    const task = { _id: "t1", short_id: "ct-5", from_call: "c1", title: "Samvit: take on paid ads", status: "open", created_at: 1 };
    const pri = (over: Partial<CallPriorityRow>): CallPriorityRow => ({ _id: over.short_id!, title: "T", status: "active", rank: 1, user_id: "u-jason", owner: "Jason Benn", steps: [], items: [], ...over } as CallPriorityRow);
    const board = pri({ short_id: "pri-1", title: "Calls board", rank: 2, call_items: [{ call: "c1", item: "jason: Ship the calls board" }] });
    const inbox = pri({ short_id: "pri-2", title: "Inbox", rank: 1, call_items: [{ call: "c1", item: "Jason: ship the calls board" }] });
    const ads = pri({ short_id: "pri-3", title: "Ads", rank: 3, user_id: "u-sam", owner: "Samvit", items: [{ kind: "task", id: "t5", short_id: "ct-5", title: "Take on paid ads", status: "open", priority: "high", critical: true, state: "unstarted", last_active_at: 0, by: "pass" }] } as Partial<CallPriorityRow>);
    const elsewhere = pri({ short_id: "pri-4", title: "Other call", call_items: [{ call: "c2", item: "Jason: ship the calls board" }] });

<<<<<<< HEAD
    test("each ask carries the priorities that took it up (its words cited, or its task on a milestone), best ranked first; the call lists those asks first by rank and names who is still allocating", () => {
=======
    test("each ask sits under each person's best-ranked priority that took it up (its words cited, or its task among its items), owner by owner; the rest go last, and the call names who is still allocating", () => {
>>>>>>> 1a2a38660 (Draw priorities as flat item lists and drop milestones from web)
      const samBoard = pri({ short_id: "pri-5", title: "Sam's board", rank: 4, user_id: "u-sam", owner: "Samvit", call_items: [{ call: "c1", item: "Jason: ship the calls board" }] });
      const [fc] = buildFollowThrough([call], [task], [], [], [board, inbox, ads, elsewhere, samBoard], { "u-jason": 2_000, "u-sam": 2_000, "u-cam": 500 });
      const byTitle = (t: string) => fc.items.find((i) => i.title.includes(t))!;
      expect(byTitle("calls board").priorities.map((p) => p.short_id)).toEqual(["pri-2", "pri-1", "pri-5"]);
      // Jason's #1 before Samvit's #3; the ask no list took keeps its place after them.
      expect(fc.items.map((i) => i.title)).toEqual(["ship the calls board", "Samvit: take on paid ads", "pass the securities exam"]);
      expect(fc.allocating).toEqual(["Cam"]);
    });

    test("a call no priority took anything from keeps the call's order", () => {
      const [fc] = buildFollowThrough([call], [task], [], [], [elsewhere], {});
      expect(fc.items.map((i) => i.title)).toEqual(["Samvit: take on paid ads", "ship the calls board", "pass the securities exam"]);
    });

    test("ranks on two people's lists tie by the call's order; a done priority sorts with the asks on no list", () => {
      const first = pri({ short_id: "pri-6", rank: 2, user_id: "u-sam", owner: "Samvit", call_items: [{ call: "c1", item: "Cam: pass the securities exam" }] });
      const second = pri({ short_id: "pri-7", rank: 2, call_items: [{ call: "c1", item: "Jason: ship the calls board" }] });
      const done = pri({ short_id: "pri-8", rank: null, status: "done", steps: [{ key: "s1", title: "x", tier: "critical", tier_set_by: "pass", refs: [{ kind: "task", id: "ct-5" }], done: true }] } as any);
      const [fc] = buildFollowThrough([call], [task], [], [], [first, second, done], {});
      expect(fc.items.map((i) => i.title)).toEqual(["ship the calls board", "pass the securities exam", "Samvit: take on paid ads"]);
    });

    test("an ask's standing: the best-ranked list it is on and its owner, each other person's best one, else its assignee or whom it was asked of", () => {
      const samBoard = pri({ short_id: "pri-5", rank: 4, user_id: "u-sam", owner: "Samvit", call_items: [{ call: "c1", item: "Jason: ship the calls board" }] });
      const [fc] = buildFollowThrough([call], [{ ...task, assignee_info: { name: "Ana Diaz" } }], [], [], [board, inbox, samBoard], {});
      const byTitle = (t: string) => standingOf(fc.items.find((i) => i.title.includes(t))!);
      const shipped = byTitle("calls board");
      expect([shipped.owner, shipped.priority?.short_id, shipped.others.map((p) => p.short_id)]).toEqual(["Jason Benn", "pri-2", ["pri-5"]]);
      expect(byTitle("paid ads")).toEqual({ owner: "Ana Diaz", priority: null, others: [] });
      expect(byTitle("securities")).toEqual({ owner: "Cam", priority: null, others: [] });
      expect(standingOf({ priorities: [] })).toEqual({ owner: undefined, priority: null, others: [] });
    });

    test("the chip's words: the rank, else why the priority holds none (done, idle, stashed, snoozed, finished by its work), and the line its label and +N tooltip spell out", () => {
      const counts = { critical_total: 0, critical_done: 0 } as CallPriorityRow["counts"];
      const at = (over: Partial<CallPriorityRow>) => pri({ short_id: "pri-9", title: "Ads", owner: "Ashot Petrosian", mine: false, counts, ...over });
      const cases: Array<[Partial<CallPriorityRow>, string, string]> = [
        [{ rank: 2 }, "#2", "Ashot's priority #2: Ads"],
        [{ rank: null, status: "done" }, "· done", "Ashot's done priority: Ads"],
        [{ rank: null, status: "quiet" }, "· idle", "Ashot's idle priority: Ads"],
        [{ rank: null, status: "set_aside" }, "· stashed", "Ashot's stashed priority: Ads"],
        [{ rank: null, snoozed_until: Date.now() + 3_600_000 }, "· sleeping", "Ashot's sleeping priority: Ads"],
        [{ rank: null, counts: { ...counts, critical_total: 2, critical_done: 2 } }, "· done", "Ashot's done priority: Ads"],
      ];
      for (const [over, place, line] of cases) expect([placeOf(at(over)), placeLine(at(over))]).toEqual([place, line]);
    });

    test("still allocating: while the summary is written, or once it landed past how far the person's pass has read; never for someone with no pass or an empty summary", () => {
      expect(stillAllocating(call, "u-cam", { "u-cam": 1_099 })).toBe(true);
      expect(stillAllocating(call, "u-cam", { "u-cam": 1_100 })).toBe(false);
      expect(stillAllocating(call, "u-cam", {})).toBe(false);
      expect(stillAllocating({ ...call, summary_status: "pending" }, "u-cam", { "u-cam": 5_000 })).toBe(true);
      expect(stillAllocating({ ...call, summary_status: "failed" }, "u-cam", { "u-cam": 0 })).toBe(false);
      expect(stillAllocating({ ...call, summary: "", action_items: [] }, "u-cam", { "u-cam": 0 })).toBe(false);
      expect(stillAllocating({ ...call, summary_at: null }, "u-cam", { "u-cam": 999 })).toBe(true);
    });
  });
});
