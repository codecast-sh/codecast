// Which flows may run with no task (docs/architecture/changes.md CH11).
import { describe, expect, test } from "bun:test";
import { parseWorkflowSource } from "./parser";
import { namesTask, optInRefusal, runsTaskless } from "./namesTask";
import { BUILTIN_WORKFLOW_TEMPLATES } from "./templates";

const flow = (script: string, takes = "change,branch", more = "") => `digraph f {
  graph [kind="line", takes="${takes}"${more}]
  start [shape=Mdiamond]
  check [shape=parallelogram, script="${script}"]
  exit [shape=Msquare]
  start -> check -> exit
}`;
const parse = (source: string) => parseWorkflowSource(source);

describe("namesTask", () => {
  test("a bare or braced $task_id counts; one that says what to do without a task does not, nor a longer name", () => {
    expect(namesTask(parse(flow("echo $task_id")))).toEqual(["check"]);
    expect(namesTask(parse(flow("echo ${task_id}")))).toEqual(["check"]);
    for (const script of ["echo $run_ref", "deploy ${task_id:+--task x}", "echo ${task_id:-none}", "echo $task_idle"]) expect(namesTask(parse(flow(script)))).toEqual([]);
  });

  test("a profile command the flow calls counts by its own words, and one it does not call does not", () => {
    const vars = { "line.commands.check": "./check.sh $task_id", "line.commands.ship": "ship $task_id" };
    expect(namesTask(parse(flow("$line.commands.check")), vars)).toEqual(["[line.commands] check"]);
    expect(namesTask(parse(flow("true")), vars)).toEqual([]);
  });
});

describe("the opt-in", () => {
  test("a flow that opts in and names a task itself is refused; one that takes a task is not", () => {
    const named = flow("echo $task_id");
    expect(optInRefusal(parse(named), named)).toBe('takes="change" says it runs with no task, but check names $task_id: write $run_ref, or say takes="task,branch"');
    const taskFlow = flow("echo $task_id", "task,branch");
    expect(optInRefusal(parse(taskFlow), taskFlow)).toBeNull();
    const clean = flow("echo $run_ref");
    expect(optInRefusal(parse(clean), clean)).toBeNull();
    expect([named, taskFlow, clean].map((s) => runsTaskless(parse(s)))).toEqual([false, false, true]);
  });

  test("a variant that only inherits the opt-in and names a task runs on a carrier rather than being refused", () => {
    const variant = `digraph ours {\n  graph [extends="change"]\n  check [shape=parallelogram, script="./check.sh $task_id"]\n}`;
    const graph = parse(variant);
    expect(graph.takes).toContain("change");
    expect(optInRefusal(graph, variant)).toBeNull();
    expect(runsTaskless(graph)).toBe(false);
  });

  test("the shipped Ship and personal Ship run with no task", () => {
    for (const slug of ["change", "personal"]) {
      const source = BUILTIN_WORKFLOW_TEMPLATES[slug as keyof typeof BUILTIN_WORKFLOW_TEMPLATES] as unknown as string;
      const graph = parse(source);
      expect([slug, namesTask(graph), optInRefusal(graph, source), runsTaskless(graph)]).toEqual([slug, [], null, true]);
    }
  });
});
