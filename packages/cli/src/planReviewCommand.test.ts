// `cast plan review`: which files may go up (inside the session's folder after links are resolved, a regular file,
// under the size limit), what the verb says after an ask, and what --check exits with.
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { spawnSync } from "node:child_process";
import { PLAN_FILE_MAX_BYTES } from "@codecast/shared/contracts/planReview";
import { askedLines, checkLine, planFileTitle, readPlanFile, runPlanReview } from "./planReviewCommand";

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

describe("planFileTitle", () => {
  test("the first heading, else the file's name", () => {
    expect(planFileTitle("intro\n## Second\n# Later", "a/b.md")).toBe("Second");
    expect(planFileTitle("no heading", "docs/plans/2026-rollout.md")).toBe("2026-rollout");
  });
});

describe("runPlanReview", () => {
  const harness = (answer: Record<string, unknown>) => {
    const said: string[] = [];
    const posts: Array<{ route: string; body: Record<string, any> }> = [];
    const deps = { post: async (route: string, body: Record<string, unknown>) => { posts.push({ route, body: body as any }); return answer; }, sessionId: "sess-1", folder, say: (l: string) => said.push(l) };
    return { said, posts, deps };
  };

  test("an ask sends the text, its relative path and its title, and tells the agent to end its turn", async () => {
    const h = harness({ state: "waiting", plan: "pl-7", round: 1, short_id: "sd-9", title: "Rollout" });
    expect(await runPlanReview(h.deps, "docs/plans/rollout.md")).toBe(0);
    expect(h.posts[0]).toMatchObject({ route: "/cli/plan/review", body: { session_id: "sess-1", path: "docs/plans/rollout.md", title: "Rollout", text: "# Rollout\n\nStep one.\n" } });
    expect(h.said.join("\n")).toContain("End your turn now");
    expect(h.said[0]).toContain("Review requested");
  });

  test("a file that cannot go up sends nothing", async () => {
    const h = harness({});
    expect(await runPlanReview(h.deps, "../elsewhere/x.md")).toBe(1);
    expect(h.posts).toHaveLength(0);
  });

  test("--check exits 0 only for the approved text, and says why not otherwise", async () => {
    for (const [state, code] of [["approved", 0], ["new", 1], ["waiting", 1], ["changes", 1]] as const) {
      const h = harness({ state, round: 2 });
      expect(await runPlanReview(h.deps, "docs/plans/rollout.md", { check: true })).toBe(code);
      expect(h.posts[0].body.check).toBe(true);
      expect(h.said[0]).toContain(state === "approved" ? "approved: docs/plans/rollout.md" : "not approved");
    }
  });

  test("an approved text asked again says so and starts nothing new", () => {
    expect(askedLines({ state: "approved", plan: "pl-7", round: 2, title: "Rollout" }, "f.md")).toEqual(['Already approved: "Rollout" (pl-7), round 2. Start.']);
    expect(checkLine({ state: "new", round: 3 }, "f.md")).toContain("was never approved (the last round, 3, was another text)");
  });
});
