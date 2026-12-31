// A run registered with its change (docs/architecture/changes.md CH7), and the graph text an older machine is handed.
import { describe, expect, test } from "bun:test";
import * as fs from "node:fs";
import * as path from "node:path";
import { forOlderRunner } from "@codecast/shared/contracts/codeChange";
import { createRun, readFacts } from "./runCreate";

/** A server whose create answers `answer`, or refuses with it. */
const server = (answer: any) => {
  const asked: any[] = [];
  return { asked, post: async (route: string, body: any) => { asked.push({ route, body }); if (answer instanceof Error) throw answer; return answer; } };
};

describe("createRun", () => {
  test("a run with no change is created as it always was", async () => {
    const s = server({ run_id: "r1" });
    expect(await createRun(s.post, { task_id: "ct-9" }, { facts: { branch: "feature" } })).toEqual({ result: { run_id: "r1" } });
    expect(s.asked).toEqual([{ route: "/cli/workflow-runs/create", body: { task_id: "ct-9" } }]);
  });

  test("the change and what the start knows of it go with the run, and the answer says what it is on", async () => {
    const answer = { run_id: "r1", change: { short_id: "chg-7" }, task_short_id: "ct-501" };
    const s = server(answer);
    expect(await createRun(s.post, {}, { change: "chg-7", facts: { branch: "feature", needs_task: true } })).toEqual({ result: answer, changeId: "chg-7", taskId: "ct-501" });
    expect(s.asked[0].body).toEqual({ change_id: "chg-7", branch: "feature", needs_task: true });
  });

  test("a refusal stops the start: no run is made without the change it was started for", async () => {
    const s = server(new Error("chg-7 already has a live run"));
    await expect(createRun(s.post, { task_id: "ct-9" }, { change: "chg-7" })).rejects.toThrow("already has a live run");
    expect(s.asked).toHaveLength(1);
  });
});

test("readFacts takes what cast flow run wrote and nothing else", () => {
  expect(readFacts('{"branch":"feature"}')).toEqual({ branch: "feature" });
  for (const bad of [undefined, "", "{", "null", "7"]) expect(readFacts(bad)).toEqual({});
});

test("a graph sent to an older machine names only what its runner fills and its cast knows", () => {
  const said = forOlderRunner('cast flow note "$why" -t blocker; review $work_ref with $work_command, end on: $verdict_command ($run_ref)');
  expect(said).toBe('cast task comment $task_id "$why" -t blocker; review task $task_id with cast task context $task_id, end on: cast task verdict $task_id approve|changes|reject --note - ($task_id)');
});

test("a note said on a named ref keeps its ref, and no shipped flow sends an older machine a command its cast lacks", () => {
  expect(forOlderRunner('`cast flow note --on $run_ref "..." -t progress`')).toBe('`cast task comment $task_id "..." -t progress`');
  const root = path.join(import.meta.dir, "templates");
  const lines = (fs.readdirSync(root, { recursive: true }) as string[]).filter((f) => /\.(cast|md|sh)$/.test(f)).flatMap((f) => fs.readFileSync(path.join(root, f), "utf-8").split("\n")).filter((l) => l.includes("cast flow note") && !l.startsWith("#"));
  expect(lines.length).toBeGreaterThan(5);
  // `$run_dir`-like names stay; only `--on`, `flow note` and a missing ref would be refused there.
  for (const l of lines) expect(forOlderRunner(l)).not.toMatch(/cast flow note|cast task comment (?!\$task_id\b)|cast task comment[^\n]*--on /);
});
