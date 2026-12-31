import { describe, expect, test } from "bun:test";
import { originGap, originSteps, type DecisionOrigin } from "./decisionOrigin";

const session = (id: string, title: string, extra = {}) => ({ kind: "session" as const, conversation_id: id, title, readable: true, ...extra });
const brief = (text: string, by_title?: string) => ({ launched: true, brief: { text, at: 2, message_id: `m-${text}`, ...(by_title ? { by_title } : {}) } });
const said = (id: string) => ({ kind: "message" as const, text: "Do it.", by_name: "Ana", at: 1, conversation_id: id, message_id: "m1" });
const read = (o: DecisionOrigin) => originSteps(o).map((s) => `${s.lead ? "*" : ""}${s.kind}:${s.by ?? ""}>${s.title ?? s.ref ?? ""}`);

describe("originSteps", () => {
  test("a person's words lead, then each brief names the session that gave it, then the task", () => {
    expect(read({ raw: said("a"), hops: [session("a", "Lead"), session("b", "Worker", brief("Go", "Lead")), { kind: "task", short_id: "ct-1", title: "T" }] }))
      .toEqual(["*message:Ana>", "brief:Lead>Worker", "task:>T"]);
  });
  test("a task that stood before the session that picked it up keeps its place above the words", () => {
    expect(read({ raw: said("a"), hops: [{ kind: "task", short_id: "ct-1", title: "T" }, session("a", "Mine")] })).toEqual(["task:>T", "*message:Ana>"]);
  });
  test("with no person's words the first brief leads, over a task body an agent wrote", () => {
    const task = { kind: "task" as const, short_id: "ct-1", title: "T" };
    const o: DecisionOrigin = { raw: { kind: "task", text: "body", at: 3, task_short_id: "ct-1" }, hops: [session("a", "Lead"), session("b", "Worker", brief("Go", "Lead")), { ...task, by_agent: true }] };
    expect(read(o)).toEqual(["session:>Lead", "*brief:Lead>Worker", "task:>T"]);
  });
  test("a brief whose writer is not known is never credited to the session listed before it", () => {
    const hops = [session("a", "Nightly sweep"), { kind: "task" as const, short_id: "ct-1", title: "T", by_agent: true as const }, session("b", "Worker", brief("Go"))];
    expect(read({ raw: null, hops })).toEqual(["session:>Nightly sweep", "task:>T", "*brief:>Worker"]);
  });
  test("a person's own task leads over a brief", () => {
    const o: DecisionOrigin = { raw: { kind: "task", text: "body", at: 1, task_short_id: "ct-1" }, hops: [{ kind: "task", short_id: "ct-1", title: "T", by_person: true, by_name: "Ana" }, session("b", "Worker", brief("Go"))] };
    expect(read(o)).toEqual(["*task:Ana>T", "brief:>Worker"]);
  });
  test("a place the viewer cannot open has no link and no words", () => {
    expect(originSteps({ raw: null, hops: [session("a", "x", { title: undefined, readable: false }), { kind: "call", call_id: "c", readable: false }] }).every((s) => !s.open && !s.text && !s.lead)).toBe(true);
  });
});

describe("originGap", () => {
  const gap = (o: DecisionOrigin) => originGap(o, originSteps(o));
  test("a person's words need no explanation; an agent's brief does", () => {
    expect(gap({ raw: said("a"), hops: [session("a", "Mine")] })).toBeNull();
    expect(gap({ raw: null, hops: [session("a", "Lead"), session("b", "Worker", brief("Go"))] })).toBe("No person asked for this directly");
  });
  test("a call the viewer can open is where it started, summary or none", () => {
    expect(gap({ raw: null, hops: [{ kind: "call", call_id: "c", readable: true }] })).toBeNull();
  });
  test("a task a person or a tracker filed is never told as nobody asking, named or not, with a body or without", () => {
    const filed = (author: object) => ({ raw: null, hops: [{ kind: "task" as const, title: "T", ...author }, session("b", "Worker", brief("Go"))] });
    expect(gap(filed({ by_person: true }))).toBeNull();
    expect(gap(filed({ tracker: { name: "Linear", ref: "ENG-1" } }))).toBeNull();
    expect(gap(filed({ by_agent: true }))).toBe("No person asked for this directly");
  });
  test("words set aside are not told as nobody asking", () => {
    expect(gap({ raw: null, hops: [session("a", "Lead")], set_aside: true })).toBe("It came out of a session working on several requests");
  });
  test("a start out of reach is not told as nobody asking", () => {
    expect(gap({ raw: null, hops: [session("a", "x", { readable: false })] })).toBe("It started somewhere you cannot open");
    expect(gap({ raw: null, hops: [session("a", "x")], exhausted: true })).toBe("The chain is too long to read to its start");
  });
});
