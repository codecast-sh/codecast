// What a station says of its run (docs/architecture/changes.md CH11): `cast flow note`, and the note a reviewer files
// with its verdict (CH10), on the change and on the task its followers read.
import { afterEach, beforeEach, describe, expect, spyOn, test } from "bun:test";
import { Command } from "commander";
import { registerFlowCommands, type FlowDeps } from "./flowCommand";

const HEAD = "c".repeat(40);
const NAMES = ["change_id", "task_id", "run_id"] as const;
const was = Object.fromEntries(NAMES.map((k) => [k, process.env[k]]));
const env = (vars: Partial<Record<(typeof NAMES)[number], string>>) => { for (const k of NAMES) if (vars[k]) process.env[k] = vars[k]; else delete process.env[k]; };
let spies: Array<ReturnType<typeof spyOn>> = [];
const said: string[] = [];
beforeEach(() => {
  said.length = 0;
  const say = (...a: unknown[]) => void said.push(a.join(" "));
  spies = [spyOn(console, "log").mockImplementation(say), spyOn(console, "error").mockImplementation(say)];
});
afterEach(() => { for (const s of spies) s.mockRestore(); env(was as Record<string, string>); });

/** `cast flow <args>` from the session jx7revu; `answer` is the server. Returns what it was sent, and the exit when it stopped. */
async function flow(args: string[], answer: (route: string, body: any) => any = () => ({ ok: true })) {
  const sent: Array<{ route: string; body: any }> = [];
  const never = () => { throw new Error("not asked"); };
  const deps: FlowDeps = {
    cliPost: async (route, body) => { sent.push({ route: route.replace("/cli/", ""), body }); return answer(route, body); },
    callingSession: () => "jx7revu", subjectSession: never, realCwd: () => process.cwd(), readWorkspace: never, directoryWorkspace: never, writeWorkspace: never, requireFlows: never,
  };
  const program = new Command("cast").exitOverride();
  registerFlowCommands(program, deps);
  const exit = process.exit;
  let code = null as number | null;
  process.exit = ((c?: number) => { code ??= c ?? 0; throw new Error("exit"); }) as typeof process.exit;
  try { await program.parseAsync(["node", "cast", "flow", ...args]).catch((e: Error) => { if (code === null) throw e; }); } finally { process.exit = exit; }
  return { sent, code };
}

describe("cast flow note", () => {
  test("a station's blocker goes on its change by its run, once, and the server says whether the task heard", async () => {
    env({ change_id: "chg-7", task_id: "ct-9", run_id: "r1" });
    const { sent } = await flow(["note", "CI is red", "-t", "blocker"], () => ({ note_id: "n", on_task: true }));
    expect(sent).toEqual([{ route: "code-changes/note", body: { change: "chg-7", kind: "blocker", text: "CI is red", run_id: "r1", conversation_id: "jx7revu" } }]);
    await flow(["note", "Rebased", "-t", "progress"], () => ({ note_id: "n", on_task: false }));
    expect(said).toEqual(["Noted on chg-7 and its task", "Noted on chg-7"]);
  });

  test("a run with no change says it on its task", async () => {
    env({ task_id: "ct-9", run_id: "r1" });
    expect((await flow(["note", "Rebased", "-t", "progress"])).sent.map((s) => s.route)).toEqual(["work/comment"]);
    expect(said).toEqual(["Noted on ct-9"]);
  });

  test("--on names another change: this run is not said to have said it", async () => {
    env({ change_id: "chg-7", task_id: "ct-9", run_id: "r1" });
    const { sent } = await flow(["note", "Held", "-t", "blocker", "--on", "chg-8"]);
    expect(sent.map((s) => s.route)).toEqual(["code-changes/note"]);
    expect(sent[0]!.body).toEqual({ change: "chg-8", kind: "blocker", text: "Held", conversation_id: "jx7revu" });
  });

  test("--on the run's own change, as a prompt writes it, still says which run speaks", async () => {
    env({ change_id: "chg-7", task_id: "ct-9", run_id: "r1" });
    expect((await flow(["note", "Rebased", "-t", "progress", "--on", "chg-7"])).sent.map((s) => s.body)).toMatchObject([{ change: "chg-7", run_id: "r1" }]);
  });

  test("nowhere to say it, and a server that takes it nowhere, both fail", async () => {
    env({});
    expect((await flow(["note", "Held"])).code).toBe(1);
    expect(said[0]).toContain("name one with --on chg-N");
    env({ change_id: "chg-7", run_id: "r1" });
    said.length = 0;
    expect((await flow(["note", "Held"], () => { throw new Error("Change not found"); })).code).toBe(1);
    expect(said).toEqual(["Not said: Change not found"]);
  });
});

describe("cast flow review-verdict --note", () => {
  const verdict = ["review-verdict", "--verdict", "approve", "--head", HEAD, "--note", "Reads well", "--run", "r1"];
  test("approve is filed as ship, its note with it", async () => {
    env({});
    const { sent } = await flow(verdict, () => ({ run_id: "r1", node_id: "review" }));
    expect(sent.map((s) => s.route)).toEqual(["workflow-runs/review-verdict"]);
    expect(sent[0]!.body).toMatchObject({ verdict: "ship", head_sha: HEAD, note: "Reads well", run_id: "r1" });
    expect(said).toEqual([`recorded ship on ${HEAD.slice(0, 10)} for review`]);
  });

  test("the findings in its note are filed on the change and the task the server names, and one that fails is said", async () => {
    env({});
    const note = "high src/a.ts:3 drops the last row\nlow src/b.ts:9 reads oddly\nThe rest reads well.";
    const { sent, code } = await flow(["review-verdict", "--verdict", "changes", "--head", HEAD, "--run", "r1", "--note", note], (route, body) => {
      if (route.endsWith("/review-verdict")) return { run_id: "r1", node_id: "review", change_id: "c7", task_id: "t9" };
      if (body.file_path === "src/b.ts") throw new Error("no room");
      return { id: "f1" };
    });
    expect(code).toBeNull();
    const filed = sent.slice(1).map((s) => s.body);
    expect(filed).toMatchObject([{ file_path: "src/a.ts", line_number: 3, severity: "high", change_id: "c7", task_id: "t9", conversation_id: "jx7revu" }, { file_path: "src/b.ts" }]);
    expect(said).toEqual([`recorded changes on ${HEAD.slice(0, 10)} for review`, "1/2 findings recorded on the change", "verdict recorded; 1 finding not filed:", "  src/b.ts:9: no room"]);
  });

  test("a verdict the server refuses is not said to be recorded", async () => {
    env({});
    const { code } = await flow(verdict, () => { throw new Error("That head is not this run's"); });
    expect(code).toBe(1);
    expect(said).toEqual(["the review verdict was not recorded: That head is not this run's"]);
  });
});
