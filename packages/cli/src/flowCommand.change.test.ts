// `cast flow run` on a change's own record (docs/architecture/changes.md CH7, CH11), the whole command on a real
// repository with a fake `cast` for what it spawns and a fake server: with no task, on a task, against a server from
// before changes, again after a start that failed, on a change an earlier ct- run named, placed on a machine whose CLI
// knows no changes, and in a repository whose own commands name $task_id.
import { describe, expect, test } from "bun:test";
import * as fs from "node:fs";
import * as path from "node:path";
import { castFlow, dir, factsOf, git, repo, setDevices, T, useFlowWorld } from "./flowCommand.change.testkit";
import { readFrozenChange, writeFrozenChange } from "./workflow/flowChangeFile";
import { lineRunDir } from "./workflow/runNames";

useFlowWorld();
const RUN = ["run", "ship-now", "--branch", "feature"];
const facts = factsOf;
const MADE_FOR = "A change run through the Ship now flow (ship-now).\n\nWritten in jx7wrtr. What was asked for, and by whom, is in that session: read it before changing what this delivers.";

describe("cast flow run on a change's record", () => {
  test("no task: the run carries the change alone, under its name, and asks for the summary a person reads first", async () => {
    const root = repo();
    const r = await castFlow(root, RUN);
    expect(r.code).toBeNull();
    expect(r.carriers).toEqual([]);
    expect(r.flag("--task")).toBeUndefined();
    expect(r.flag("--change-id")).toBe("chg-7");
    expect(facts(r)).toEqual({ branch: "feature", repository: "o/r", source: "branch" });
    // Who wrote it is read from its commits, whoever ran the flow.
    expect(r.resolved).toHaveLength(1);
    expect(r.resolved[0]).toMatchObject({ source: "branch", branch: "feature", default_branch: "main", writers: [{ session: "jx7wrtr", paths: ["new.txt"], commit_subject: "add new.txt" }] });
    expect(readFrozenChange(lineRunDir(root, "ship-now-chg-7"))).toMatchObject({ branch: "feature", worktree: "ship-now-chg-7", change: "chg-7" });
    expect(r.said).toContain("Ship now started on chg-7");
    expect(r.said).toContain("chg-7 has no summary yet, and it is what a person reads first");
    expect(r.said).toContain('cast change edit chg-7 --summary "');
  }, T);

  test("--title and --summary go on the change, and a change with a summary is not asked for one", async () => {
    const r = await castFlow(repo(), [...RUN, "--title", "New file", "--summary", "Adds the file people asked for"], { change: { summary: "Adds the file people asked for" } });
    expect(r.resolved[0]).toMatchObject({ title: "New file", summary: "Adds the file people asked for" });
    expect(r.said).not.toContain("no summary yet");
  }, T);

  test("a named task: the change is for it and the run is on both, still under the change's name", async () => {
    const root = repo();
    const r = await castFlow(root, [...RUN, "--task", "ct-9"], { tasks: { "ct-9": { short_id: "ct-9", title: "New file", status: "open" } }, change: { task: { short_id: "ct-9", title: "New file" } } });
    expect(r.code).toBeNull();
    expect(r.resolved[0]).toMatchObject({ task_id: "ct-9", task_named: true });
    expect([r.flag("--task"), r.flag("--change-id")]).toEqual(["ct-9", "chg-7"]);
    expect(r.carriers).toEqual([]);
    expect(r.said).toContain("Ship now started on chg-7 for ct-9");
    expect(fs.existsSync(path.join(root, ".codecast/worktrees/ship-now-chg-7"))).toBe(true);
  }, T);

  test("a server from before changes: the run goes on a task made for it, as it always did, with nothing said of changes", async () => {
    const root = repo();
    const r = await castFlow(root, RUN, { old: true });
    expect(r.code).toBeNull();
    expect(r.carriers).toEqual([["task", "create", "Run feature through Ship now", "-d", MADE_FOR, "--found-during", "none"]]);
    expect([r.flag("--task"), r.flag("--change-id")]).toEqual(["ct-501", undefined]);
    expect(readFrozenChange(lineRunDir(root, "ship-now-ct-501"))?.change).toBeUndefined();
    expect(r.said).toContain("Ship now started on ct-501");
    expect(r.said).not.toContain("chg-");
    expect(r.said).not.toContain("newer deployment");
  }, T);

  test("with no record, the summary goes on the task the run is on: into the one made for it, or said on the one named", async () => {
    const summary = "Adds the file people asked for";
    const refuse = { message: "Changes are not being recorded yet", status: 409 };
    const comments = (r: { casts: string[][] }) => r.casts.filter((c) => c[1] === "comment");
    const made = await castFlow(repo(), [...RUN, "--summary", summary], { refuse });
    expect(made.carriers.map((c) => c[4])).toEqual([`${MADE_FOR}\n\n${summary}`]);
    expect(comments(made)).toEqual([]);
  }, T);

  test("a named task hears it once the run has started, and not when the start failed or a change holds it", async () => {
    const root = repo();
    const summary = "Adds the file people asked for";
    const refuse = { message: "Changes are not being recorded yet", status: 409 };
    const go = (server: object) => castFlow(root, [...RUN, "--task", "ct-9", "--summary", summary], { tasks: { "ct-9": { short_id: "ct-9", title: "New file", status: "open" } }, ...server });
    const comments = (r: { casts: string[][] }) => r.casts.filter((c) => c[1] === "comment");
    const fails = path.join(dir, "state", "run-fails");
    fs.writeFileSync(fails, "");
    const failed = await go({ refuse });
    expect([failed.code, comments(failed)]).toEqual([1, []]);
    fs.rmSync(fails);
    const settled = () => { for (const name of fs.readdirSync(path.join(root, ".codecast/worktrees"))) { const at = new Date(Date.now() - 600_000); fs.utimesSync(path.join(root, ".codecast/worktrees", name, ".git"), at, at); } };
    settled();
    const started = await go({ refuse });
    expect(started.said).toContain("Ship now started on ct-9");
    expect(comments(started)).toEqual([["task", "comment", "-t", "progress", "--", "ct-9", summary]]);
  }, T);

  test("a retry after a failed start is the same start: it finds the change the first one reserved and makes no task", async () => {
    const root = repo({ script: "echo $task_id", takes: "task,branch" });
    const fails = path.join(dir, "state", "run-fails");
    fs.writeFileSync(fails, "");
    const first = await castFlow(root, RUN);
    expect(first.code).toBe(1);
    expect(first.said).toContain("no room");
    fs.rmSync(fails);
    // Past the minutes in which its worktree could be another start's, still on its way (runBranch.ts YOUNG_TREE_MS).
    const at = new Date(Date.now() - 600_000);
    fs.utimesSync(path.join(root, ".codecast/worktrees/ship-now-chg-7/.git"), at, at);
    const again = await castFlow(root, RUN);
    expect(again.said).toContain("Ship now started on chg-7");
    // The server makes the task this flow needs, with the run.
    expect([...first.carriers, ...again.carriers]).toEqual([]);
    expect([again.flag("--task"), again.flag("--change-id"), facts(again).needs_task]).toEqual([undefined, "chg-7", true]);
    expect(again.resolved[0]).toEqual(first.resolved[0]);
  }, T);

  test("a change a ct- run named keeps that branch, worktree and run directory", async () => {
    const name = "ship-now-ct-9";
    const root = repo({ branch: `codecast/${name}` });
    const tip = git(root, "rev-parse", `codecast/${name}`);
    writeFrozenChange(lineRunDir(root, name), { source: "branch", base: tip, tip, branch: `codecast/${name}`, worktree: name, paths: ["new.txt"], shared: [], held: [] });
    const r = await castFlow(root, ["run", "ship-now", "--branch", `codecast/${name}`], { change: { branch: `codecast/${name}`, worktree: name } });
    expect(r.code).toBeNull();
    expect(r.flag("--change-id")).toBe("chg-7");
    expect(readFrozenChange(lineRunDir(root, name))).toMatchObject({ worktree: name, change: "chg-7" });
    expect(fs.existsSync(lineRunDir(root, "ship-now-chg-7"))).toBe(false);
    expect(fs.existsSync(path.join(root, ".codecast/worktrees", name))).toBe(true);
  }, T);

  test("placed on a machine whose CLI knows no changes: the start is refused and nothing is made", async () => {
    setDevices([{ device_id: "dev-2", hostname: "studio", label: "studio", online: true, cli_version: "1.1.0", platform: "darwin" }]);
    const r = await castFlow(repo(), [...RUN, "--change", "chg-7", "--device", "studio"]);
    expect(r.code).toBe(1);
    expect(r.said).toContain("does not know changes: run cast update there");
    expect(r.casts).toEqual([]);
  }, T);

  test("placed there with no change named, it is a run on a task as before changes", async () => {
    setDevices([{ device_id: "dev-2", hostname: "studio", label: "studio", online: true, cli_version: "1.1.0", platform: "darwin" }]);
    const r = await castFlow(repo(), [...RUN, "--device", "studio"]);
    expect(r.code).toBeNull();
    expect(r.resolved).toEqual([]);
    expect([r.flag("--task"), r.flag("--change-id"), r.flag("--device")]).toEqual(["ct-501", undefined, "dev-2"]);
  }, T);

  test("a repository whose own commands name $task_id has the server put a task under its runs, whatever the flow says", async () => {
    const root = repo({ script: "$line.commands.check", files: { ".codecast/line.toml": '[line.commands]\ncheck = "./check.sh $task_id"\n' } });
    const r = await castFlow(root, RUN);
    expect(r.code).toBeNull();
    expect(r.carriers).toEqual([]);
    expect([r.flag("--task"), r.flag("--change-id"), facts(r).needs_task]).toEqual([undefined, "chg-7", true]);
    expect(r.said).toContain("Ship now started on chg-7: Check");
  }, T);

  test("a flow that opts in to running with no task and names $task_id itself is refused, with the fix", async () => {
    const r = await castFlow(repo({ script: "echo $task_id" }), RUN);
    expect(r.code).toBe(1);
    expect(r.said).toContain("write $run_ref");
    expect(r.casts).toEqual([]);
  }, T);

  test("a change another run is shipping does not start, and nothing is made", async () => {
    const root = repo();
    const r = await castFlow(root, RUN, { refuse: { message: "chg-7 is in a run already", status: 409 } });
    expect(r.code).toBe(1);
    expect(r.said).toContain("✗ chg-7 is in a run already");
    expect(r.casts).toEqual([]);
    expect(fs.existsSync(path.join(root, ".codecast/worktrees"))).toBe(false);
  }, T);
});
