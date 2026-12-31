// `cast change` (docs/architecture/changes.md CH13, CH16): what each verb asks the server and what a reader is shown.
import { afterEach, beforeEach, describe, expect, spyOn, test } from "bun:test";
import { Command } from "commander";
import type { CodeChangeDetail, CodeChangeRow } from "@codecast/shared/contracts/codeChange";
import { changeArg, formatChange, formatChangeList, registerChangeCommand, rowState } from "./changeCommand";

const NOW = Date.now();
const row = (more: Partial<CodeChangeRow> = {}): CodeChangeRow => ({
  _id: "c7", short_id: "chg-7", user_id: "u1", workspace: "team:dir", title: "New file", title_source: "writer", source: "session", repository: "o/r", branch: "codecast/change-chg-7", created_at: NOW - 60_000, updated_at: NOW, ...more,
});
const detail = (more: Partial<CodeChangeDetail> = {}): CodeChangeDetail => ({
  ...row(), task: null, owner: "Ana", writer: null, asked_by: null, writers: [], pr: null, runs: [], notes: [], findings: [], decision: null, reach: null, reach_read: "none", deploys: false, commits: [], later: [], ...more,
});
const plain = (s: string) => s.replace(/\x1b\[[0-9;]*m/g, "");

const said: string[] = [];
let spies: Array<ReturnType<typeof spyOn>> = [];
beforeEach(() => {
  said.length = 0;
  const say = (...a: unknown[]) => void said.push(plain(a.join(" ")));
  spies = [spyOn(console, "log").mockImplementation(say), spyOn(console, "error").mockImplementation(say)];
});
afterEach(() => { for (const s of spies) s.mockRestore(); });

/** `cast change <args>`; returns what the server was sent and the exit code when it stopped. */
async function change(args: string[], answer: (route: string, body: any) => any = () => row()) {
  const sent: Array<[string, any]> = [];
  const flow = {
    cliPost: async (route: string, body: any) => { sent.push([route.replace("/cli/", ""), body]); return answer(route, body); },
    callingSession: () => "jx7mine", realCwd: () => "/", readWorkspace: async (team?: string) => ({ kind: "team", teamId: team ?? "active" }),
    directoryWorkspace: async () => ({ ws: { kind: "team", teamId: "dir" }, ownsDefault: true, personal: false }),
  };
  const program = new Command("cast").exitOverride();
  registerChangeCommand(program, { flow } as any);
  const exit = process.exit;
  let code = null as number | null;
  process.exit = ((c?: number) => { code ??= c ?? 0; throw new Error("exit"); }) as typeof process.exit;
  try { await program.parseAsync(["node", "cast", "change", ...args]).catch((e: Error) => { if (code === null) throw e; }); } finally { process.exit = exit; }
  return { sent, code };
}

test("changeArg takes chg-N however it is typed, and says what a task or a word is", () => {
  expect(changeArg("chg-7")).toBe("chg-7");
  expect(changeArg("CHG-7")).toBe("chg-7");
  expect(() => changeArg("ct-9")).toThrow("ct-9 is a task. Its changes: cast change ls --task ct-9");
  expect(() => changeArg("feature")).toThrow('"feature" is not a change');
});

test("a list row says how its change ended, else whether it started", () => {
  const word = (more: Partial<CodeChangeRow>) => rowState(row(more)).word;
  expect([word({}), word({ started_at: 1 }), word({ landed_at: 3 }), word({ landed_at: 3, reverted_at: 4 })]).toEqual(["not started", "open", "landed", "reverted"]);
  expect(word({ started_at: 1, closed_at: 5 })).toBe("dropped");
});

test("the list names each change, where it stands and where its code is", () => {
  const lines = plain(formatChangeList([row({ started_at: NOW }), row({ short_id: "chg-12", title: "Fix it", pr_number: 4, landed_at: NOW })])).split("\n");
  expect(lines[0]).toBe("chg-7   open    New file");
  expect(lines[1]).toContain("o/r codecast/change-chg-7");
  expect(lines[2]).toBe("chg-12  landed  Fix it");
  expect(lines[3]).toContain("o/r#4");
});

describe("one change in full", () => {
  test("a change with no summary says how to write one, and one that ended does not ask", () => {
    expect(plain(formatChange(detail()))).toContain('No summary yet: cast change edit chg-7 --summary "');
    expect(plain(formatChange(detail({ landed_at: NOW, landed_sha: "a".repeat(40) })))).not.toContain("No summary yet");
    expect(plain(formatChange(detail({ summary: "Adds the file\npeople asked for" })))).toContain("  Adds the file\n  people asked for");
  });

  test("a linked row the reader may not see is named as private and nothing more", () => {
    const out = plain(formatChange(detail({ task: { private: true }, writer: { private: true }, decision: { private: true } as any, runs: [{ private: true, live: true }] })));
    for (const words of ["a private task", "a private session", "a private decision"]) expect(out).toContain(words);
    expect(out).not.toContain("Runs");
  });

  test("its task, runs and notes are listed, a failed run with its first line of why", () => {
    const out = plain(formatChange(detail({
      task: { _id: "t", short_id: "ct-9", title: "The task", status: "open" },
      runs: [{ _id: "r1", status: "failed", user_id: "u1", created_at: NOW, updated_at: NOW, current_node_id: "check", fail_reason: "tests are red\nmore", node_statuses: [] }],
      notes: [{ _id: "n", kind: "blocker", text: "CI is red", created_at: NOW, author: "Ana", session: null }],
    })));
    expect(out).toContain("ct-9 The task");
    expect(out).toMatch(/failed at check: tests are red /);
    expect(out).toMatch(/blocker: CI is red Ana/);
  });
});

describe("the verbs", () => {
  test("ls reads this directory's workspace, never the team last picked in the app, or everything of one task", async () => {
    const mine = await change(["ls", "--mine", "--repo", "o/r"], () => []);
    expect(mine.sent).toEqual([["code-changes/list", { team_id: "dir", repository: "o/r", mine: true, open: true, limit: 30 }]]);
    expect(said).toEqual(["No open changes. Landed and closed ones: cast change ls --all"]);
    expect((await change(["ls", "--team", "other"], () => [])).sent[0]![1]).toMatchObject({ team_id: "other" });
    expect((await change(["ls", "--task", "ct-9"], () => [])).sent[0]![1]).toEqual({ task: "ct-9", limit: 30 });
  });

  test("--json prints the server's rows as they are", async () => {
    await change(["ls", "--json"], () => [row()]);
    expect(JSON.parse(said[0]!)).toEqual([row()]);
    said.length = 0;
    await change(["show", "chg-7", "--json"], () => detail());
    expect(JSON.parse(said[0]!).short_id).toBe("chg-7");
  });

  test("create reserves one by name, for the task it is given", async () => {
    const { sent } = await change(["create", "New file", "--summary", "Adds it", "--task", "ct-9", "--branch", "feature", "--repo", "o/r"], () => ({ short_id: "chg-8" }));
    expect(sent).toEqual([["code-changes/resolve", { source: "named", title: "New file", project_path: "/", repository: "o/r", conversation_id: "jx7mine", summary: "Adds it", task_id: "ct-9", task_named: true, branch: "feature" }]]);
    expect(said).toEqual(["ok Created chg-8: New file"]);
  });

  test("link sends its task alone: --no-task unlinks, and nothing named is refused", async () => {
    expect((await change(["link", "chg-7", "--task", "ct-9"])).sent[0]![1]).toEqual({ change: "chg-7", task: "ct-9" });
    expect((await change(["link", "chg-7", "--no-task"])).sent[0]![1]).toEqual({ change: "chg-7", task: null });
    said.length = 0;
    const none = await change(["link", "chg-7"]);
    expect([none.code, none.sent, said[0]]).toEqual([1, [], "Error: Say what to link: --task or --no-task"]);
  });

  test("edit writes the title or the summary, and note says something on it", async () => {
    expect((await change(["edit", "chg-7", "--summary", "What and why"])).sent).toEqual([["code-changes/update", { change: "chg-7", summary: "What and why" }]]);
    expect((await change(["edit", "chg-7"])).code).toBe(1);
    expect((await change(["note", "chg-7", "Held", "-t", "blocker"])).sent).toEqual([["code-changes/note", { change: "chg-7", kind: "blocker", text: "Held", conversation_id: "jx7mine" }]]);
  });

  test("drop closes its pull request too, and says so when that fails", async () => {
    const dropped = { short_id: "chg-7", dropped: true, pull_request: { repository: "o/r", number: 4 } };
    const r = await change(["drop", "chg-7", "--note", "not needed"], () => dropped);
    expect(r.sent).toEqual([["code-changes/drop", { change: "chg-7", note: "not needed" }], ["pr/close", { repository: "o/r", number: 4 }]]);
    expect((await change(["drop", "chg-7", "--keep-pr"], () => dropped)).sent).toEqual([["code-changes/drop", { change: "chg-7" }]]);
    said.length = 0;
    const open = await change(["drop", "chg-7"], (route) => { if (route.endsWith("/close")) throw new Error("no access"); return dropped; });
    expect(open.code).toBe(1);
    expect(said.at(-1)).toBe("Error: chg-7 is dropped, but its pull request o/r#4 is still open: no access. Close it: cast pr close o/r#4");
    expect((await change(["drop", "chg-7"], () => ({ short_id: "chg-7", dropped: false, pull_request: null }))).code).toBe(1);
  });

  test("switch asks for one of the two by name, on or off", async () => {
    expect((await change(["switch", "minting", "on"], () => ({ which: "minting", on: true }))).sent).toEqual([["code-changes/switch", { which: "minting", on: true }]]);
    expect(said).toEqual(["ok minting is on"]);
    expect((await change(["switch", "minting", "on", "--repo", "a/b", "--repo", "c/d"], () => ({ which: "minting", on: true, repositories: ["a/b", "c/d"] }))).sent[0]![1]).toEqual({ which: "minting", on: true, repositories: ["a/b", "c/d"] });
    expect(said.at(-1)).toBe("ok minting is on for a/b, c/d");
    const none = await change(["switch", "minting", "maybe"]);
    expect([none.code, none.sent]).toEqual([1, []]);
  });

  test("a server's refusal is printed in its own words", async () => {
    const r = await change(["show", "chg-7"], () => { throw new Error("Change not found: chg-7"); });
    expect([r.code, said]).toEqual([1, ["Error: Change not found: chg-7"]]);
  });
});
