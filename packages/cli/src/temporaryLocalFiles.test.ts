import { afterAll, beforeEach, describe, expect, test } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { RECENT_WRITE_MS, createRemover, isSafeSessionId, type FileDeps } from "./temporaryLocalFiles.js";

// Every agent directory here is a temp dir. No agent binary is ever run: the delete command is a stub.
const scratch = fs.mkdtempSync(path.join(os.tmpdir(), "temporary-files-"));
afterAll(() => fs.rmSync(scratch, { recursive: true, force: true }));

const ID = "11111111-2222-4333-8444-555555555555";
const OTHER = "99999999-8888-4777-8666-555555555555";
const OLD = new Date(Date.now() - 2 * RECENT_WRITE_MS);

let n = 0;
let world: { claude: string; codex: string; outside: string };
beforeEach(() => {
  const root = path.join(scratch, `w${n++}`);
  world = { claude: path.join(root, ".claude"), codex: path.join(root, ".codex"), outside: path.join(root, "elsewhere") };
  for (const dir of [path.join(world.claude, "projects", "proj"), path.join(world.codex, "sessions", "2026", "12", "21"), world.outside]) fs.mkdirSync(dir, { recursive: true });
});

function put(file: string, text = "{}\n", mtime: Date | null = OLD): string {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, text);
  if (mtime) fs.utimesSync(file, mtime, mtime);
  return file;
}
const transcript = (id = ID, project = "proj") => put(path.join(world.claude, "projects", project, `${id}.jsonl`));
const rollout = (id = ID) => put(path.join(world.codex, "sessions", "2026", "12", "21", `rollout-2026-12-21T10-00-00-${id}.jsonl`));

function deps(extra: Partial<FileDeps> = {}): FileDeps {
  return { claudeConfigDirs: () => [world.claude], codexHome: () => world.codex, isRunning: () => false, ...extra };
}
const remove = (id: string, extra: Partial<FileDeps> = {}) => createRemover(deps(extra)).remove(id);

describe("a deleted session's own files go", () => {
  test("the Claude transcript and the Codex rollout are deleted, and another session's files stay", async () => {
    const t = transcript();
    const r = rollout();
    const otherT = transcript(OTHER);
    const otherR = rollout(OTHER);
    const out = await remove(ID);
    expect(out.map((o) => `${o.agent}:${o.action}`).sort()).toEqual(["claude:deleted", "codex:deleted"]);
    expect(fs.existsSync(t)).toBe(false);
    expect(fs.existsSync(r)).toBe(false);
    expect(fs.existsSync(otherT) && fs.existsSync(otherR)).toBe(true);
  });

  test("a session with no local file reports nothing", async () => {
    expect(await remove(ID)).toEqual([]);
  });

  test("the transcript in a second Claude config dir goes too", async () => {
    const second = path.join(scratch, `w${n}-second`);
    const file = put(path.join(second, "projects", "p2", `${ID}.jsonl`));
    const out = await remove(ID, { claudeConfigDirs: () => [world.claude, second] });
    expect(out.map((o) => o.action)).toEqual(["deleted"]);
    expect(fs.existsSync(file)).toBe(false);
  });

  test("a plain agent directory that is itself a symlink is the agent's own and is allowed", async () => {
    const real = path.join(scratch, `w${n}-real`);
    const file = put(path.join(real, "projects", "proj", `${ID}.jsonl`));
    const link = path.join(scratch, `w${n}-link`);
    fs.symlinkSync(real, link);
    const out = await remove(ID, { claudeConfigDirs: () => [link] });
    expect(out.map((o) => o.action)).toEqual(["deleted"]);
    expect(fs.existsSync(file)).toBe(false);
  });
});

describe("symlinks are never followed", () => {
  test("a symlinked transcript is refused: the link and its target stay", async () => {
    const target = put(path.join(world.outside, "precious.jsonl"), "keep\n");
    const link = path.join(world.claude, "projects", "proj", `${ID}.jsonl`);
    fs.symlinkSync(target, link);
    const out = await remove(ID);
    expect(out).toEqual([expect.objectContaining({ agent: "claude", action: "refused" })]);
    expect(fs.lstatSync(link).isSymbolicLink()).toBe(true);
    expect(fs.readFileSync(target, "utf8")).toBe("keep\n");
  });

  test("a symlinked Codex rollout is refused too", async () => {
    const target = put(path.join(world.outside, "rollout.jsonl"), "keep\n");
    const link = path.join(world.codex, "sessions", "2026", "12", "21", `rollout-2026-12-21T10-00-00-${ID}.jsonl`);
    fs.symlinkSync(target, link);
    const out = await remove(ID);
    expect(out).toEqual([expect.objectContaining({ agent: "codex", action: "refused" })]);
    expect(fs.existsSync(target) && fs.lstatSync(link).isSymbolicLink()).toBe(true);
  });

  test("a project folder that links outside the agent directory is refused, its file untouched", async () => {
    const outsideProject = path.join(world.outside, "proj-elsewhere");
    const file = put(path.join(outsideProject, `${ID}.jsonl`), "keep\n");
    fs.symlinkSync(outsideProject, path.join(world.claude, "projects", "linked"));
    const out = await remove(ID);
    expect(out).toEqual([expect.objectContaining({ agent: "claude", action: "refused" })]);
    expect(fs.readFileSync(file, "utf8")).toBe("keep\n");
  });

  test("a projects dir that resolves outside the agent directory is refused", async () => {
    fs.rmSync(path.join(world.claude, "projects"), { recursive: true });
    const file = put(path.join(world.outside, "proj", `${ID}.jsonl`), "keep\n");
    fs.symlinkSync(world.outside, path.join(world.claude, "projects"));
    const out = await remove(ID);
    expect(out).toEqual([expect.objectContaining({ agent: "claude", action: "refused" })]);
    expect(fs.readFileSync(file, "utf8")).toBe("keep\n");
  });

  test("a Codex sessions dir that resolves outside the codex home is not walked", async () => {
    fs.rmSync(path.join(world.codex, "sessions"), { recursive: true });
    const file = put(path.join(world.outside, `rollout-2026-12-21T10-00-00-${ID}.jsonl`), "keep\n");
    fs.symlinkSync(world.outside, path.join(world.codex, "sessions"));
    expect(await remove(ID)).toEqual([]);
    expect(fs.readFileSync(file, "utf8")).toBe("keep\n");
  });

  test("an id that is a path is refused before any lookup", async () => {
    const file = put(path.join(world.outside, "x.jsonl"), "keep\n");
    for (const id of ["../elsewhere/x", "a/b", "..", "a..b", "", `${ID}\0`]) {
      expect(isSafeSessionId(id)).toBe(false);
      expect(await remove(id)).toEqual([expect.objectContaining({ action: "refused" })]);
    }
    expect(fs.existsSync(file)).toBe(true);
  });
});

describe("a running session is never touched", () => {
  test("an agent for the session runs: nothing goes, and it is reported as busy", async () => {
    const t = transcript();
    const r = rollout();
    const out = await remove(ID, { isRunning: (id) => id === ID });
    expect(out).toEqual([expect.objectContaining({ action: "busy" })]);
    expect(fs.existsSync(t) && fs.existsSync(r)).toBe(true);
  });

  test("a file written a moment ago is held back even when no process is found", async () => {
    const t = put(path.join(world.claude, "projects", "proj", `${ID}.jsonl`), "{}\n", null);
    const out = await remove(ID);
    expect(out).toEqual([expect.objectContaining({ agent: "claude", action: "busy" })]);
    expect(fs.existsSync(t)).toBe(true);
  });

  test("the running check is asked about this session's id", async () => {
    transcript();
    const asked: string[] = [];
    await remove(ID, { isRunning: (id) => (asked.push(id), false) });
    expect(asked).toEqual([ID]);
  });
});

describe("a shared store is left alone, or deleted through the agent's own command", () => {
  const OC = "ses_1a2b3c4d5e6f7g8h9i0j";

  test("with no delete command the store is left and the outcome says why", async () => {
    const out = await remove(OC);
    expect(out).toEqual([expect.objectContaining({ agent: "opencode", action: "left", reason: expect.stringContaining("one database") })]);
  });

  test("the agent's delete command is run with the session id and nothing else", async () => {
    const calls: [string, string[]][] = [];
    const out = await remove(OC, { runAgent: async (command, args) => (calls.push([command, args]), { code: 0, output: "" }) });
    expect(calls).toEqual([["opencode", ["session", "delete", OC]]]);
    expect(out).toEqual([expect.objectContaining({ agent: "opencode", action: "deleted" })]);
  });

  test("a failing command leaves the store, and a command that cannot start does too", async () => {
    expect(await remove(OC, { runAgent: async () => ({ code: 1, output: "no such session" }) })).toEqual([expect.objectContaining({ action: "left" })]);
    const missing = Object.assign(new Error("gone"), { code: "ENOENT" });
    expect(await remove(OC, { runAgent: async () => { throw missing; } })).toEqual([expect.objectContaining({ action: "left", reason: expect.stringContaining("ENOENT") })]);
  });

  test("a running OpenCode session is not deleted under the agent", async () => {
    let ran = 0;
    const out = await remove(OC, { isRunning: () => true, runAgent: async () => (ran++, { code: 0, output: "" }) });
    expect(ran).toBe(0);
    expect(out).toEqual([expect.objectContaining({ action: "busy" })]);
  });
});
