// Asking the server which change a start is of (docs/architecture/changes.md CH7).
import { afterAll, describe, expect, test } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { ChangeRefused, changeFacts, changeWriters, checkoutKey, mergeWriters, namedChange, resolveBody, resolveFlowChange, taskChangeBranch, type FlowChange, type ResolveStart } from "./flowChangeRecord";
import { spawnSync } from "./proc.js";

const top = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "change-record-")));
spawnSync("git", ["init", "-q", "-b", "main", top]);
afterAll(() => fs.rmSync(top, { recursive: true, force: true }));

const FOUND = { short_id: "chg-7", change_id: "c7", workspace: "team:dir", made: false, landed: false };
const DETAIL = { short_id: "chg-7", title: "New file", source: "session", branch: "codecast/change-chg-7", runs: [], task: null };
const START: ResolveStart = { top, graph: { name: "change" }, source: "session", conversation: "jx7a", preview: { session: "jx7a", conversation: "jx7a", paths: ["a.txt"], shared: [], unpushed: [] } as any };
type Answers = Record<string, any>;
/** A server by route tail; an Error answer is thrown, a function is asked. */
const server = (answers: Answers) => {
  const asked: Array<[string, any]> = [];
  return { asked, cliPost: async (route: string, body: any) => {
    const key = route.replace("/cli/", "").replace("code-changes/", "");
    asked.push([key, body]);
    const a = typeof answers[key] === "function" ? answers[key](body) : answers[key];
    if (a instanceof Error) throw a;
    return a ?? null;
  } };
};
const refusal = (message: string, status?: number) => Object.assign(new Error(message), status ? { status } : {});

test("a branch is sent with the commit it stands at, one this checkout has not got without, and a session's edits with none", async () => {
  const tree = spawnSync("git", ["-C", top, "write-tree"], { encoding: "utf-8" }).stdout.trim();
  const sha = spawnSync("git", ["-C", top, "-c", "user.name=t", "-c", "user.email=t@t", "commit-tree", tree, "-m", "x"], { encoding: "utf-8" }).stdout.trim();
  spawnSync("git", ["-C", top, "update-ref", "refs/heads/feature", sha]);
  const at = async (o: Partial<ResolveStart>) => (await resolveBody({ ...START, preview: null, ...o })).head_sha;
  expect(sha).toHaveLength(40);
  expect([await at({ source: "branch", branch: "feature" }), await at({ source: "branch", branch: "elsewhere" }), await at({ branch: "feature" })]).toEqual([sha, undefined, undefined]);
});

describe("the writers a change is sent with", () => {
  test("one row a session, its files once each, a commit's subject kept", () => {
    expect(mergeWriters([{ session: "a", paths: ["1", "2", "2"] }, { session: "", paths: ["x"] }, { session: "b", paths: ["1"] }, { session: "a", paths: ["2", "3"], commit_subject: "fix" }])).toEqual([
      { session: "a", paths: ["1", "2", "3"], commit_subject: "fix" }, { session: "b", paths: ["1"] },
    ]);
  });

  test("a session's change names whoever else is in its files and wrote the commits under it", async () => {
    const preview = { session: "jx7a", conversation: "jx7aFULL", paths: ["a.txt", "b.txt"], shared: [{ path: "b.txt", also: ["jx7b"] }], unpushed: [{ session: "jx7c", files: ["c.txt"], subject: "under it" }, { session: null, files: ["d.txt"], subject: "by hand" }] } as any;
    expect(await changeWriters(top, { preview })).toEqual([
      { session: "jx7aFULL", paths: ["a.txt", "b.txt"] }, { session: "jx7b", paths: ["b.txt"] }, { session: "jx7c", paths: ["c.txt"], commit_subject: "under it" },
    ]);
  });

  test("a checkout's pass names each group's session and leaves out what no session wrote", async () => {
    const pass = { groups: [{ session: { id: "jx7a", conversation_id: "jx7aFULL" }, paths: ["a.txt"], message: "feat: a\n\nbody" }, { session: null, paths: ["b.txt"], message: "loose" }], unpushed: [] } as any;
    expect(await changeWriters(top, { pass })).toEqual([{ session: "jx7aFULL", paths: ["a.txt"], commit_subject: "feat: a" }]);
  });
});

describe("resolveFlowChange", () => {
  test("the change found, with who wrote it and what the caller says it does", async () => {
    const s = server({ resolve: FOUND, get: DETAIL });
    expect(await resolveFlowChange(s, { ...START, summary: "Adds the file" })).toEqual({ short_id: "chg-7", change_id: "c7", workspace: "team:dir", branch: "codecast/change-chg-7", worktree: null, title: "New file", source: "session" });
    expect(s.asked[0]![1]).toMatchObject({ source: "session", conversation_id: "jx7a", project_path: top, summary: "Adds the file", writers: [{ session: "jx7a", paths: ["a.txt"] }] });
  });

  test("a change the caller names is the one the server must answer with", async () => {
    await expect(resolveFlowChange(server({ resolve: { ...FOUND, short_id: "chg-3" } }), { ...START, change: "chg-7" })).rejects.toThrow("chg-7 was named and the server answered with chg-3");
  });

  test("edits are not frozen as a change whose code is a branch a person made", async () => {
    const s = server({ resolve: FOUND, get: { ...DETAIL, branch: "feature" } });
    await expect(resolveFlowChange(s, { ...START, change: "chg-7" })).rejects.toThrow("cast flow run --branch feature");
    expect((await resolveFlowChange(s, { ...START, source: "branch", branch: "feature", preview: null }))?.branch).toBe("feature");
  });

  test("a server that keeps none, silently; one that failed, with a line: the start goes on without", async () => {
    const said: string[] = [];
    const none = async (err: Error) => resolveFlowChange(server({ resolve: err }), START, (l) => said.push(l));
    expect(await none(refusal("this codecast server has no /cli/code-changes/resolve route — it needs a newer deployment"))).toBeNull();
    expect(await none(refusal("Changes are not being recorded yet", 400))).toBeNull();
    expect(said).toEqual([]);
    expect(await none(refusal("Server error", 500))).toBeNull();
    expect(said).toEqual(["no change is recorded for this run: Server error"]);
  });

  test("a change another run ships, one the caller may not write and one on main stop the start", async () => {
    for (const err of [refusal("chg-7 is in a run already", 409), refusal("Not yours", 403)]) await expect(resolveFlowChange(server({ resolve: err }), START)).rejects.toThrow(ChangeRefused);
    await expect(resolveFlowChange(server({ resolve: { ...FOUND, landed: true } }), START)).rejects.toThrow("chg-7 is on main already");
    await expect(resolveFlowChange(server({ resolve: FOUND, get: { ...DETAIL, runs: [{ _id: "r", status: "paused" }] } }), START)).rejects.toThrow("A run of chg-7 is live (paused)");
    await expect(resolveFlowChange(server({ resolve: FOUND, get: { ...DETAIL, runs: [{ private: true, live: true }] } }), START)).rejects.toThrow("A run of chg-7 is live;");
  });

  test("a change the caller named stops the start on any refusal: it asked for that one", async () => {
    await expect(resolveFlowChange(server({ resolve: refusal("No such change", 404) }), { ...START, change: "chg-7" })).rejects.toThrow("No such change");
    await expect(resolveFlowChange(server({ resolve: refusal("this codecast server has no /cli/code-changes/resolve route") }), { ...START, change: "chg-7" })).rejects.toThrow(ChangeRefused);
  });

  test("a branch is a change whoever ships it: a session the server does not hold goes unnamed", async () => {
    const s = server({ resolve: (b: any) => (b.conversation_id ? refusal("Session not found", 404) : FOUND), get: DETAIL });
    expect((await resolveFlowChange(s, { ...START, source: "branch", branch: "feature", preview: null }))?.short_id).toBe("chg-7");
    // A session codecast never synced has no conversation to tie its own edits to.
    const never = server({});
    expect(await resolveFlowChange(never, { ...START, conversation: undefined })).toBeNull();
    expect(never.asked).toEqual([]);
  });
});

describe("a change named by its id", () => {
  const at = (row: object, session?: string, edits = false) => namedChange(server({ get: { ...DETAIL, writer: { conversation_id: "jx7aFULL" }, ...row } }), "chg-7", { top, session, hasOwnEdits: async () => edits });
  test("its code is the writer's own edits, else its pull request, else its branch", async () => {
    expect((await at({}, "jx7a", true)).subject).toEqual({ session: "jx7a" });
    expect((await at({}, "jx7a", false)).subject).toEqual({ branch: "codecast/change-chg-7" });
    expect((await at({}, "jx7b", true)).subject).toEqual({ branch: "codecast/change-chg-7" });
    expect((await at({ pr_number: 4 })).subject).toEqual({ pr: "4" });
    expect((await at({ source: "checkout", checkout_key: await checkoutKey(top) })).subject).toEqual({ checkout: true });
  });
  test("one named before it had code takes the edits of the session that named it, or of whoever ships one named from a shell", async () => {
    const named = { source: "named", branch: undefined };
    expect((await at(named, "jx7a", true)).subject).toEqual({ session: "jx7a" });
    expect((await at({ ...named, writer: null }, "jx7b", true)).subject).toEqual({ session: "jx7b" });
    await expect(at(named, "jx7b", true)).rejects.toThrow("run it from the session that wrote it");
    await expect(at({ ...named, writer: { private: true } }, "jx7b", true)).rejects.toThrow("no branch or pull request yet");
    await expect(at(named, "jx7a", false)).rejects.toThrow("this session has no uncommitted edits here");
    // Code it already has is its code.
    expect((await at({ ...named, branch: "feature" }, "jx7a", true)).subject).toEqual({ branch: "feature" });
    expect((await at({ ...named, pr_number: 4 }, "jx7a", true)).subject).toEqual({ pr: "4" });
  });
  test("one whose code the caller names beside it is read for its id alone, and still not when it is on main", async () => {
    const told = (row: object) => namedChange(server({ get: { ...DETAIL, source: "named", branch: undefined, writer: null, ...row } }), "chg-7", { top, told: true, hasOwnEdits: async () => false });
    expect(await told({})).toEqual({ short_id: "chg-7", subject: null });
    await expect(told({ landed_at: 5 })).rejects.toThrow("on main already");
  });
  test("one with no code yet, one on main and a word that is no change are refused", async () => {
    await expect(at({ branch: undefined })).rejects.toThrow("no branch or pull request yet");
    await expect(at({ landed_at: 5 })).rejects.toThrow("on main already");
    await expect(namedChange(server({}), "feature", { top, hasOwnEdits: async () => false })).rejects.toThrow("feature is no change");
  });
});

test("a task named alone runs on its one open change's branch, and on none when it has two", async () => {
  expect(await taskChangeBranch(server({ list: [{ branch: "feature" }] }), "ct-9")).toBe("feature");
  expect(await taskChangeBranch(server({ list: [{ branch: "a" }, { branch: "b" }] }), "ct-9")).toBeNull();
  expect(await taskChangeBranch(server({ list: refusal("no route") }), "ct-9")).toBeNull();
});

test("the facts a run starts with say when its flow needs a task the server must make", () => {
  const change = { short_id: "chg-7", source: "pr", repository: "o/r", pr_number: 4 } as FlowChange;
  expect(changeFacts(change, { branch: "feature", needsTask: true })).toEqual({ branch: "feature", repository: "o/r", pr_number: 4, source: "pr", needs_task: true });
  expect(changeFacts(change, { needsTask: false })).toEqual({ repository: "o/r", pr_number: 4, source: "pr" });
});
