import { describe, expect, test } from "bun:test";
import { formatScheduledTask, formatSessionMessage, isPassReply, isPassReplyStart } from "@codecast/shared/contracts";
import { jumpRowForMessage } from "../../components/conversationScroll";
import type { Message, TimelineItem } from "../../components/conversation/types";
import { buildPassRuns } from "../passRuns";
import { buildTurnAggregates } from "../turnAggregates";
import { classifyUserRows } from "../userRowKinds";

type Row = Partial<Message> & { role: string };
let n = 0;
const wake = (from = "jx7bm3n"): Row => ({ role: "user", content: formatSessionMessage(from, "Checks are green.", { intent: "inform" }) });
const trigger = (title: string): Row => ({ role: "user", content: formatScheduledTask({ title, body: "Look at CI." }) });
const person = (content = "How is it going?"): Row => ({ role: "user", content });
const say = (content: string): Row => ({ role: "assistant", content });
const pass = (): Row => say("[pass]");
const tool = (name = "Bash", input: object = { command: "ls" }): Row => ({ role: "assistant", content: "", tool_calls: [{ id: `t${n}`, name, input: JSON.stringify(input) }] as any });
const result = (): Row => ({ role: "user", content: "", tool_results: [{ tool_use_id: `t${n}`, content: "ok" }] as any });

function fold(rows: Row[]) {
  const messages = rows.map((r, i) => ({ _id: `m${i}`, timestamp: 1000 + i, ...r })) as Message[];
  n++;
  const timeline: TimelineItem[] = messages.map((data) => ({ type: "message", data, timestamp: data.timestamp }));
  const kinds = classifyUserRows(timeline, messages, {});
  return { messages, timeline, kinds, ...buildPassRuns(timeline, (id) => kinds.get(id)) };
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
    expect(r.runs.get("m2")).toMatchObject({ count: 1, senders: [{ sessionId: "jx7bm3n" }], at: 1006 });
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

  test("a wake that lands while the agent works on another is the same turn", () => {
    const r = fold([wake(), tool(), result(), wake("jx7zzzz"), pass()]);
    expect(folded(r)).toEqual(["m0", "m1", "m3", "m4"]);
    expect(r.runs.get("m0")!.count).toBe(2);
  });

  test("a question put to the person keeps its turn", () => {
    const r = fold([wake(), tool("Bash", { command: 'cast decide "Ship it?" -o "Ship" -o "No"' }), result(), pass()]);
    expect(folded(r)).toEqual(["m3"]);
  });
});

test("a jump to a folded message opens its line, and a pass lands on it", () => {
  const passRuns = fold([wake(), pass(), wake(), pass()]);
  const at = (id: string) => jumpRowForMessage(id, "full", { absorbed: new Set(), receiptOf: new Map(), turnKeyOf: new Map(), passRuns });
  expect(at("m2")).toEqual({ scrollToId: "m2", expandKey: "m0" });
  expect(at("m3")).toEqual({ scrollToId: "m0", expandKey: "m0" });
});

test("compact keeps the reply before a passed trigger as the turn's last words", () => {
  const { messages, timeline, kinds } = fold([person(), say("Going well."), trigger("CI on main"), pass()]);
  const { lastTextOf } = buildTurnAggregates({ timeline, messages, userKindOf: (id) => kinds.get(id)?.kind, messageAuthors: new Map(), hasMoreBelow: false });
  expect([...lastTextOf.values()]).toEqual(["m1"]);
});
