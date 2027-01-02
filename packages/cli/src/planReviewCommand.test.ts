// `cast plan review`: which files may go up (inside the session's folder after links are resolved, a regular file,
// under the size limit), what the verb says after an ask, and what --check exits with.
import { afterEach, beforeEach, describe, expect, spyOn, test } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { spawnSync } from "node:child_process";
import { PLAN_FILE_MAX_BYTES } from "@codecast/shared/contracts/planReview";
import { askedLines, checkLine, pickPlanRoot, planFileTitle, readPlanFile, runPlanReview } from "./planReviewCommand";

let root: string;
let folder: string;
let outside: string;

beforeEach(() => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), "plan-review-"));
  folder = path.join(root, "repo");
  outside = path.join(root, "elsewhere");
  fs.mkdirSync(path.join(folder, "docs", "plans"), { recursive: true });
  fs.mkdirSync(outside);
  fs.writeFileSync(path.join(folder, "docs", "plans", "rollout.md"), "# Rollout\n\nStep one.\n");
});
afterEach(() => fs.rmSync(root, { recursive: true, force: true }));

describe("readPlanFile", () => {
  test("a file inside the folder goes up with its path relative to the folder", () => {
    expect(readPlanFile(folder, "docs/plans/rollout.md")).toEqual({ path: "docs/plans/rollout.md", text: "# Rollout\n\nStep one.\n" });
    expect(readPlanFile(path.join(folder, "docs"), "plans/rollout.md")).toMatchObject({ path: "plans/rollout.md" });
  });

  test("a path that climbs out of the folder is refused", () => {
    fs.writeFileSync(path.join(outside, "secret.md"), "# not yours\n");
    expect(readPlanFile(folder, "../elsewhere/secret.md")).toMatchObject({ error: expect.stringContaining("outside the session's folder") });
  });

  test("a link that leads out of the folder is refused, however it is named", () => {
    fs.writeFileSync(path.join(outside, "secret.md"), "# not yours\n");
    fs.symlinkSync(path.join(outside, "secret.md"), path.join(folder, "docs", "plans", "link.md"));
    fs.symlinkSync(outside, path.join(folder, "docs", "dir-link"));
    expect(readPlanFile(folder, "docs/plans/link.md")).toMatchObject({ error: expect.stringContaining("outside the session's folder") });
    expect(readPlanFile(folder, "docs/dir-link/secret.md")).toMatchObject({ error: expect.stringContaining("outside the session's folder") });
  });

  test("a link that stays inside the folder is followed, and goes up under the file's real name", () => {
    fs.symlinkSync(path.join(folder, "docs", "plans", "rollout.md"), path.join(folder, "latest.md"));
    expect(readPlanFile(folder, "latest.md")).toMatchObject({ path: "docs/plans/rollout.md" });
  });

  test("a directory, a pipe and a missing file are not plans", () => {
    expect(readPlanFile(folder, "docs")).toMatchObject({ error: expect.stringContaining("is not a regular file") });
    const fifo = path.join(folder, "pipe.md");
    if (spawnSync("mkfifo", [fifo]).status === 0) expect(readPlanFile(folder, "pipe.md")).toMatchObject({ error: expect.stringContaining("is not a regular file") });
    expect(readPlanFile(folder, "nope.md")).toMatchObject({ error: "nope.md does not exist" });
  });

  test("a file over the size limit is refused and says the limit; one at the limit goes up", () => {
    fs.writeFileSync(path.join(folder, "big.md"), "x".repeat(PLAN_FILE_MAX_BYTES + 1));
    expect(readPlanFile(folder, "big.md")).toMatchObject({ error: `big.md is ${PLAN_FILE_MAX_BYTES + 1} bytes; a plan to review is at most ${PLAN_FILE_MAX_BYTES} bytes` });
    fs.writeFileSync(path.join(folder, "edge.md"), "x".repeat(PLAN_FILE_MAX_BYTES));
    expect(readPlanFile(folder, "edge.md")).toMatchObject({ path: "edge.md" });
  });

  test("an empty file and a binary file are refused", () => {
    fs.writeFileSync(path.join(folder, "empty.md"), "  \n");
    fs.writeFileSync(path.join(folder, "bin.md"), Buffer.from([0x23, 0x20, 0x00, 0x01]));
    expect(readPlanFile(folder, "empty.md")).toMatchObject({ error: "empty.md is empty" });
    expect(readPlanFile(folder, "bin.md")).toMatchObject({ error: "bin.md is not text" });
  });
});

describe("a file that is not a plan to send", () => {
  test("a file named like a secret (.env, a key, credentials) is refused before it is read, whatever it holds", () => {
    for (const name of [".env", ".env.local", "deploy.pem", "id_ed25519", "credentials.json"]) {
      fs.writeFileSync(path.join(folder, name), "# a plan\n");
      expect(readPlanFile(folder, name)).toEqual({ error: `${name} looks like a secret file (a key, a credential or an .env), and a plan goes up for others to read: copy the plan into a .md file` });
    }
    expect(readPlanFile(folder, "docs/plans/rollout.md")).toMatchObject({ path: "docs/plans/rollout.md" });
  });

  test("bytes that are not valid UTF-8 are refused in one sentence, and never go up as replacement characters", () => {
    fs.writeFileSync(path.join(folder, "latin.md"), Buffer.from([0x23, 0x20, 0x70, 0x6c, 0x61, 0x6e, 0x20, 0xe9, 0x0a]));
    expect(readPlanFile(folder, "latin.md")).toEqual({ error: "latin.md is not valid UTF-8 text: save it as UTF-8, then run the command again" });
    fs.writeFileSync(path.join(folder, "ok.md"), "# plan \u00e9\n");
    expect(readPlanFile(folder, "ok.md")).toMatchObject({ text: "# plan \u00e9\n" });
  });

  test("a name that leads somewhere else by the time the file is open is refused: the path is resolved again", () => {
    // The first look sees a file inside the folder. The name then moves to a link out of the folder before the read ends.
    fs.writeFileSync(path.join(outside, "other.md"), "# other\n");
    const real = fs.realpathSync.native;
    let calls = 0;
    const spy = spyOn(fs.realpathSync, "native").mockImplementation(((p: any) => (String(p).endsWith("rollout.md") && ++calls > 1 ? path.join(outside, "other.md") : real(p))) as any);
    try {
      expect(readPlanFile(folder, "docs/plans/rollout.md")).toMatchObject({ error: expect.stringContaining("changed while it was read") });
    } finally {
      spy.mockRestore();
    }
  });
});

// A disk that ignores case spells a path its own way, and fs.realpathSync keeps the letters it was given, so docs/Plan.md and
// docs/plan.md would be two plans. The native call returns the disk's spelling. This machine's disk is case sensitive, so
// these tests can only show that the native function is asked, and that what it answers is what the path becomes.
describe("the path as the disk spells it (the native realpath is asked, shown with a stand-in on a case sensitive disk)", () => {
  test("the folder and the file are both resolved by the native call", () => {
    const native = spyOn(fs.realpathSync, "native");
    try {
      expect(readPlanFile(folder, "docs/plans/rollout.md")).toMatchObject({ path: "docs/plans/rollout.md" });
      const asked = native.mock.calls.map((c) => String(c[0]));
      expect(asked).toContain(folder);
      expect(asked).toContain(path.join(folder, "docs/plans/rollout.md"));
      const picked = pickPlanRoot([folder], "docs/plans/rollout.md", folder);
      expect(picked).toEqual({ root: folder });
    } finally {
      native.mockRestore();
    }
  });

  test("the name the disk gives is the name the plan goes up under, whatever case it was typed in", () => {
    const real = fs.realpathSync.native;
    const native = spyOn(fs.realpathSync, "native").mockImplementation(((p: string) => real(p.toLowerCase().includes(root.toLowerCase()) ? p.replace(/Docs\/Plans\/Rollout\.md$/, "docs/plans/rollout.md") : p)) as any);
    try {
      expect(readPlanFile(folder, "Docs/Plans/Rollout.md")).toMatchObject({ path: "docs/plans/rollout.md" });
    } finally {
      native.mockRestore();
    }
  });
});

describe("planFileTitle", () => {
  test("the first heading, else the file's name", () => {
    expect(planFileTitle("intro\n## Second\n# Later", "a/b.md")).toBe("Second");
    expect(planFileTitle("no heading", "docs/plans/2026-rollout.md")).toBe("2026-rollout");
  });
});

describe("the session's folder is the session's, not the shell's", () => {
  test("a shell in another folder cannot send that folder's files", async () => {
    fs.writeFileSync(path.join(outside, "plan.md"), "# Not this session's\n");
    const h = (() => {
      const posts: Array<Record<string, any>> = [];
      return { posts, deps: { post: async (_r: string, body: Record<string, unknown>) => { posts.push(body); return body.folders ? { folders: [folder] } : {}; }, sessionId: "s", cwd: outside, say: () => {} } };
    })();
    expect(await runPlanReview(h.deps, "plan.md")).toBe(1);
    expect(h.posts.filter((b) => !b.folders)).toEqual([]);
  });

  test("a session with no folder on its row refuses, and so does an error from the server", async () => {
    expect(pickPlanRoot([], "docs/plans/rollout.md", folder)).toMatchObject({ error: expect.stringContaining("no folder on record") });
    const said: string[] = [];
    expect(await runPlanReview({ post: async () => ({ error: "Session not found" }), sessionId: "s", cwd: folder, say: (l) => said.push(l) }, "docs/plans/rollout.md")).toBe(1);
  });

  test("a session started in a sub folder reads the whole repository, and the plan is named from its root", () => {
    const sub = path.join(folder, "docs");
    const picked = pickPlanRoot([sub, folder], "plans/rollout.md", sub);
    expect(picked).toEqual({ root: folder });
    expect(readPlanFile(folder, "plans/rollout.md", sub)).toMatchObject({ path: "docs/plans/rollout.md" });
  });

  test("a worktree under the session's folder, and one elsewhere that the row names, are the session's", () => {
    const under = path.join(folder, ".worktrees", "t1");
    fs.mkdirSync(under, { recursive: true });
    fs.writeFileSync(path.join(under, "plan.md"), "# Under\n");
    expect(pickPlanRoot([folder], ".worktrees/t1/plan.md", folder)).toEqual({ root: folder });
    fs.writeFileSync(path.join(outside, "plan.md"), "# Elsewhere\n");
    expect(pickPlanRoot([folder], path.join(outside, "plan.md"), folder)).toMatchObject({ error: expect.stringContaining("outside the session's folder") });
    expect(pickPlanRoot([folder, outside], path.join(outside, "plan.md"), folder)).toEqual({ root: outside });
  });

  test("two names for one place are one place, as with /tmp and /private/tmp", () => {
    const alias = path.join(root, "alias");
    fs.symlinkSync(folder, alias);
    expect(pickPlanRoot([alias], "docs/plans/rollout.md", folder)).toEqual({ root: alias });
    expect(readPlanFile(alias, "docs/plans/rollout.md", folder)).toMatchObject({ path: "docs/plans/rollout.md" });
  });
});

describe("runPlanReview", () => {
  // The first post asks the server for the session's folders; every other post is the ask or the check.
  const harness = (answer: Record<string, unknown>, folders: string[] = [folder], cwd = folder) => {
    const said: string[] = [];
    const posts: Array<{ route: string; body: Record<string, any> }> = [];
    const deps = { post: async (route: string, body: Record<string, unknown>) => { posts.push({ route, body: body as any }); return body.folders ? { folders } : answer; }, sessionId: "sess-1", cwd, say: (l: string) => said.push(l) };
    return { said, posts, deps, asked: () => posts.filter((p) => !p.body.folders) };
  };

  test("an ask sends the text, its relative path and its title, and tells the agent to end its turn", async () => {
    const h = harness({ state: "waiting", plan: "pl-7", round: 1, short_id: "sd-9", title: "Rollout" });
    expect(await runPlanReview(h.deps, "docs/plans/rollout.md")).toBe(0);
    expect(h.posts[0].body).toMatchObject({ session_id: "sess-1", folders: true });
    expect(h.asked()[0]).toMatchObject({ route: "/cli/plan/review", body: { session_id: "sess-1", path: "docs/plans/rollout.md", root: folder, title: "Rollout", text: "# Rollout\n\nStep one.\n" } });
    expect(h.said.join("\n")).toContain("End your turn now");
    expect(h.said[0]).toContain("Review requested");
  });

  test("a file that cannot go up sends nothing", async () => {
    const h = harness({});
    fs.writeFileSync(path.join(outside, "x.md"), "# x\n");
    expect(await runPlanReview(h.deps, "../elsewhere/x.md")).toBe(1);
    expect(h.asked()).toHaveLength(0);
  });

  test("--check exits 0 only for the approved text, and says why not otherwise", async () => {
    for (const [state, code] of [["approved", 0], ["new", 1], ["waiting", 1], ["changes", 1]] as const) {
      const h = harness({ state, round: 2 });
      expect(await runPlanReview(h.deps, "docs/plans/rollout.md", { check: true })).toBe(code);
      expect(h.asked()[0].body).toMatchObject({ check: true, root: folder });
      expect(h.said[0]).toContain(state === "approved" ? "approved: docs/plans/rollout.md" : "not approved");
    }
  });

  test("an approved text whose page a person changed since is not a clean approval: --check exits 1, and the ask says not to start", async () => {
    const edited = { state: "approved", round: 2, plan: "pl-7", title: "Rollout", page_edited: true };
    const h = harness(edited);
    expect(await runPlanReview(h.deps, "docs/plans/rollout.md", { check: true })).toBe(1);
    expect(h.said[0]).toMatch(/^not approved: round 2 was approved, but the plan's page holds a newer text, written by a person after the approval.*cast plan show pl-7 --json/);
    const lines = askedLines({ ...edited, existing: true }, "docs/plans/rollout.md");
    expect(lines).toHaveLength(1);
    expect(lines[0]).toContain("is approved for this file, but the plan's page holds a newer text");
    expect(lines[0]).toContain("Do not start yet");
    expect(lines[0]).not.toContain("Already approved");
  });

  test("an approved text asked again says so and starts nothing new", () => {
    expect(askedLines({ state: "approved", plan: "pl-7", round: 2, title: "Rollout" }, "f.md")).toEqual(['Already approved: "Rollout" (pl-7), round 2. Start.']);
    expect(checkLine({ state: "new", round: 3 }, "f.md")).toContain("was never approved (the last round, 3, was another text)");
  });
});
