import { describe, expect, test } from "bun:test";
import { agentSetupMarker, formatScheduledTask, formatSessionMessage } from "@codecast/shared/contracts";
import { isPassReply, isPassReplyStart } from "@codecast/shared/contracts/passReply";
import { jumpRowForMessage } from "../../components/conversationScroll";
import { isHiddenStubMessage, shownContent } from "../../components/conversation/classify";
import type { Message } from "../../components/conversation/types";
import { buildCompositeTimeline } from "../compositeTimeline";
import { buildPassRuns } from "../passRuns";
import { buildTurnAggregates } from "../turnAggregates";
import { classifyUserRows } from "../userRowKinds";

type Row = Partial<Message> & { role: string };
let n = 0;
const wake = (from = "jx7bm3n"): Row => ({ role: "user", content: formatSessionMessage(from, "Checks are green.", { intent: "inform" }) });
const trigger = (title: string): Row => ({ role: "user", content: formatScheduledTask({ title, body: "Look at CI." }) });
const report = (why: string): Row => ({ role: "user", content: formatScheduledTask({ title: `Worker jx7wwww ${why}`, workers: [{ short_id: "jx7wwww", title: "Price check", why, since: 1, state: "Waiting" }], body: "Read the result with cast read jx7wwww and act on it." }) });
const person = (content = "How is it going?"): Row => ({ role: "user", content });
const say = (content: string): Row => ({ role: "assistant", content });
const pass = (): Row => say("[pass]");
const tool = (name = "Bash", input: object = { command: "ls" }): Row => ({ role: "assistant", content: "", tool_calls: [{ id: `t${n}`, name, input: JSON.stringify(input) }] as any });
const result = (content = "ok"): Row => ({ role: "user", content: "", tool_results: [{ tool_use_id: `t${n}`, content }] as any });

// A minute apart unless the test is about messages that land closer together.
function fold(rows: Row[], gap = 60_000) {
  const messages = rows.map((r, i) => ({ _id: `m${i}`, message_uuid: `u${i}`, timestamp: i * gap, ...r })) as Message[];
  n++;
  const timeline = buildCompositeTimeline(messages, [], []);
  const kinds = classifyUserRows(timeline, messages, {});
  return { messages, timeline, kinds, ...buildPassRuns(timeline, (id) => kinds.get(id), messages) };
}
const folded = (r: ReturnType<typeof fold>) => [...r.headOf.keys()];

describe("the pass reply", () => {
  test("reads the token as a model may set it, and nothing longer", () => {
    for (const t of ["[pass]", " [pass]\n", "`[pass]`", "**[PASS]**", "[pass]."]) expect(isPassReply(t)).toBe(true);
    for (const t of ["", null, "pass", "[pass] CI is green", "All tests [pass]"]) expect(isPassReply(t)).toBe(false);
  });
  test("a reply being written is held back only while it can still be a pass", () => {
    for (const t of ["[", "[pa", "`[pass", "[pass]"]) expect(isPassReplyStart(t)).toBe(true);
    for (const t of ["", "[paid](x)", "[pass] and more", "Done"]) expect(isPassReplyStart(t)).toBe(false);
  });
});

describe("buildPassRuns", () => {
  test("folds a passed turn whole, its work included", () => {
    const r = fold([person(), say("Going well."), wake(), tool(), result(), say("Checking."), pass()]);
    expect(folded(r)).toEqual(["m2", "m3", "m5", "m6"]);
    expect(r.runs.get("m2")).toMatchObject({ count: 1, senders: [{ sessionId: "jx7bm3n" }], at: 6 * 60_000 });
  });

  test("passed turns in a row share one line, each sender named once", () => {
    const r = fold([wake(), pass(), trigger("CI on main"), pass(), wake(), wake("jx7zzzz"), pass()]);
    expect([...r.runs.keys()]).toEqual(["m0"]);
    expect(r.runs.get("m0")!.count).toBe(4);
    expect(r.runs.get("m0")!.senders.map((s) => s.sessionId ?? s.name)).toEqual(["jx7bm3n", "CI on main", "jx7zzzz"]);
  });

  test("a real reply or a person's message ends the run", () => {
    expect([...fold([wake(), pass(), wake(), say("The hotel answered."), wake(), pass()]).runs.keys()]).toEqual(["m0", "m4"]);
    expect([...fold([wake(), pass(), person(), say("Yes."), wake(), pass()]).runs.keys()]).toEqual(["m0", "m4"]);
  });

  test("a turn still running, or answered, stays on screen", () => {
    expect(fold([wake(), tool(), result()]).runs.size).toBe(0);
    expect(fold([wake(), say("The hotel answered.")]).runs.size).toBe(0);
  });

  test("never hides a person's message", () => {
    const r = fold([person(), pass()]);
    expect(folded(r)).toEqual(["m1"]);
    expect(r.runs.get("m1")!.count).toBe(0);
  });

  test("an answer the person was owed stays when a message landed mid-turn", () => {
    const r = fold([person(), tool(), result(), wake(), say("Here is your answer."), pass()]);
    expect(folded(r)).toEqual(["m5"]);
  });

  test("an answer stays when a message lands before the agent began on it", () => {
    const r = fold([person("What does it cost?"), wake(), say("It costs $40."), pass()]);
    expect(folded(r)).toEqual(["m3"]);
  });

  test("a finished worker's report folds and is named; one that needs a look stays", () => {
    const quiet = fold([report("done"), tool(), result(), pass(), report("ended"), pass()]);
    expect([...quiet.runs.values()]).toMatchObject([{ head: "m0", count: 2, senders: [{ sessionId: "jx7wwww", name: "Price check" }] }]);
    for (const why of ["blocked", "stopped", "permission_blocked"]) expect(folded(fold([report(why), tool(), result(), pass()]))).toEqual(["m3"]);
  });

  test("a wake that lands while the agent works on another is the same turn", () => {
    const r = fold([wake(), tool(), result(), wake("jx7zzzz"), pass()]);
    expect(folded(r)).toEqual(["m0", "m1", "m3", "m4"]);
    expect(r.runs.get("m0")!.count).toBe(2);
  });

  test("a question put to the person keeps its turn", () => {
    const r = fold([wake(), tool("Bash", { command: 'cast decide "Ship it?" -o "Ship" -o "No"' }), result(), pass()]);
    expect(folded(r)).toEqual(["m3"]);
  });

  test("a pass beside a question, a tool or a picture is not the turn's end", () => {
    const mixed = (over: Partial<Message>): Row => ({ ...pass(), ...over });
    const ask = { tool_calls: tool("AskUserQuestion", { questions: [] }).tool_calls };
    for (const over of [ask, { images: [{ media_type: "image/png" }] as any }]) {
      expect(folded(fold([wake(), mixed(over)]))).toEqual([]);
      expect(folded(fold([wake(), mixed(over), pass()]))).toEqual(["m2"]);
      expect(isHiddenStubMessage(mixed(over))).toBe(false);
      expect(shownContent(mixed(over))).toBe("");
    }
    // A tool with nothing for the person folds once a pass does end the turn.
    const chore = { tool_calls: tool().tool_calls };
    expect(folded(fold([wake(), mixed(chore), result()]))).toEqual([]);
    expect(folded(fold([wake(), mixed(chore), result(), pass()]))).toEqual(["m0", "m1", "m3"]);
  });
  test("a setup card its command's output draws keeps its turn", () => {
    const snapshot = tool("Bash", { command: "cast browser snapshot -i" });
    expect(folded(fold([wake(), snapshot, result(`Not paired.\n${agentSetupMarker("browser")}`), pass()]))).toEqual(["m3"]);
    expect(folded(fold([wake(), snapshot, result(), pass()]))).toEqual(["m0", "m1", "m3"]);
  });
});

test("the same message twice within a minute is two wakes once the first was passed on, and one when it is a second delivery", () => {
  const twice = fold([wake(), pass(), wake(), say("Checking."), pass()], 1000);
  expect([...twice.runs.values()].map((r) => r.count)).toEqual([2]);
  expect(folded(twice)).toEqual(["m0", "m1", "m2", "m3", "m4"]);
  const redelivered = fold([wake(), wake(), tool(), result(), wake(), pass()], 1000);
  expect([...redelivered.runs.values()].map((r) => r.count)).toEqual([1]);
});

test("a jump to a folded message opens its line, and a pass lands on it", () => {
  const passRuns = fold([wake(), pass(), wake(), pass()]);
  const at = (id: string) => jumpRowForMessage(id, "full", { absorbed: new Set(), receiptOf: new Map(), turnKeyOf: new Map(), passRuns });
  expect(at("m2")).toEqual({ scrollToId: "m2", expandKey: "m0" });
  expect(at("m3")).toEqual({ scrollToId: "m0", expandKey: "m0" });
});

const turnsOf = (r: ReturnType<typeof fold>) =>
  buildTurnAggregates({ timeline: r.timeline, messages: r.messages, userKindOf: (id) => r.kinds.get(id)?.kind, messageAuthors: new Map(), hasMoreBelow: false, passedHeadOf: r.headOf });

describe("turns around a passed run", () => {
  test("compact keeps the reply before a passed trigger as the turn's last words", () => {
    expect([...turnsOf(fold([person(), say("Going well."), trigger("CI on main"), pass()])).lastTextOf.values()]).toEqual(["m1"]);
    // m3 is progress on the way to the pass: it hides behind the line, so it cannot stand for the turn.
    expect([...turnsOf(fold([person(), say("Going well."), trigger("CI on main"), say("Checking CI."), pass()])).lastTextOf.values()]).toEqual(["m1"]);
  });

  test("a row behind the line belongs to no turn and no receipt, so opening the line shows it", () => {
    for (const opener of [trigger("CI on main"), wake()]) {
      const run = fold([person(), say("Going well."), opener, say("Checking CI."), tool(), result(), pass()]);
      const turns = turnsOf(run);
      expect(run.headOf.get("m4")).toBe("m2");
      expect(turns.turnKeyOf.has("m4")).toBe(false);
      expect(turns.absorbed.has("m4")).toBe(false);
      expect(turns.receiptOf.get("m1")).toEqual([]);
      for (const density of ["compact", "condensed"] as const) {
        expect(jumpRowForMessage("m4", density, { ...turns, passRuns: run })).toEqual({ scrollToId: "m4", expandKey: "m2" });
      }
    }
  });

  test("a later reply's time does not count from a passed wake", () => {
    const { statsOf } = turnsOf(fold([wake(), pass(), trigger("CI on main"), say("CI went red.")]));
    expect(statsOf.get("m3")!.startedAt).toBe(3 * 60_000);
  });
});

describe("routine activity outside a passed turn", () => {
  test("successful adjacent commands share the worker line without swallowing the answer", () => {
    const r = fold([tool(), result(), report("ended"), report("done"), say("The fix is live.")]);
    expect(folded(r)).toEqual(["m0", "m2", "m3"]);
    expect(r.runs.get("m0")).toMatchObject({ activity: "workers", calls: 1, count: 2 });
  });
  test("web omits result rows but still checks them before folding a command", () => {
    for (const failed of [false, true]) {
      const res = result();
      res.tool_results![0].is_error = failed;
      const r = fold([tool(), res, report("done")]);
      expect(folded(r)).toEqual(failed ? ["m2"] : ["m0", "m2"]);
    }
  });
  test("a command carrying a setup card stays outside routine worker updates", () => {
    const r = fold([tool("Bash", { command: "cast browser snapshot" }), result(agentSetupMarker("browser")), report("ended")]);
    expect(folded(r)).toEqual(["m2"]);
  });
  test("opening a note cannot reveal a command in the next worker group", () => {
    const r = fold([say("[internal]Checking[/internal]"), tool(), result(), report("done"), say("Ready")]);
    const a = turnsOf(r);
    expect(a.absorbed.has("m1")).toBe(false);
    expect(a.receiptOf.has("m0")).toBe(false);
    expect(jumpRowForMessage("m1", "condensed", { ...a, passRuns: r })).toEqual({ scrollToId: "m1", expandKey: "m1" });
    expect([...a.firstAssistOf.values()]).toEqual(["m4"]);
  });
  test("a failure, a question and a blocker remain separate", () => {
    const failed = result();
    failed.tool_results![0].is_error = true;
    expect(folded(fold([tool(), failed, report("done"), person(), report("blocked")]))).toEqual(["m2"]);
  });
  test("a working note and a pass in one message fold the turn, and opening it shows the note", () => {
    const note = "[internal]The scan is running.[/internal]";
    const both = say(note + "\n\n[pass]");
    const r = fold([wake(), tool(), result(), both, wake(), pass()]);
    expect([...r.runs.keys()]).toEqual(["m0"]);
    expect(folded(r)).toEqual(["m0", "m1", "m3", "m4", "m5"]);
    expect([...r.replies]).toEqual(["m5"]);
    expect(isHiddenStubMessage(both)).toBe(false);
    expect(shownContent(both)).toBe(note);
    // An answer the person was owed stays, and the note is a line of its own.
    const owed = fold([person(), wake(), say("It is live."), both]);
    expect(folded(owed)).toEqual(["m3"]);
    expect(owed.runs.get("m3")).toMatchObject({ activity: "internal", count: 1 });
    expect(folded(fold([wake(), say(note + "\n\nIt is live.\n\n[pass]")]))).toEqual([]);
  });
  test("only a complete, standalone agent note folds", () => {
    const note = "[internal]Checking the release queue.[/internal]";
    const r = fold([person(note), say(note), say(note + " Answer"), say("[internal]Partial"), say(note + note)]);
    expect(folded(r)).toEqual(["m1"]);
    expect(r.runs.get("m1")?.activity).toBe("internal");
    expect(r.replies.size).toBe(0);
  });
});
