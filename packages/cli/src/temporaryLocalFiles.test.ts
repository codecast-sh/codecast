import { afterAll, beforeEach, describe, expect, test } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { CLOCK_SKEW_MS, PURGE_LAG_MS, RECENT_WRITE_MS, SERVER_GRACE_MS, createRemover, isSafeSessionId, writeCutoff, type FileDeps, type SessionInfo } from "./temporaryLocalFiles.js";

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
  return { claudeConfigDirs: () => [world.claude], codexHome: () => world.codex, isRunning: () => false, isHeld: async () => false, opencodeRunning: async () => false, ...extra };
}
/** A session that expired after its files were last written (they are 20 minutes old), the way a recorded tombstone says so. */
const EXPIRED_AFTER_WRITES: SessionInfo = { expired_at: Date.now() - RECENT_WRITE_MS };
const remove = (id: string, extra: Partial<FileDeps> = {}, info: SessionInfo = {}) => createRemover(deps(extra)).remove(id, { ...EXPIRED_AFTER_WRITES, ...info });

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
    const out = await remove(ID, {}, { expired_at: Date.now() + 3_600_000 }); // expiry still ahead of the write, so only the recent write holds it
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

describe("what the cleanup does not handle is left, and said", () => {
  test("Claude's per-session folder of tool results and subagents is left in place and reported", async () => {
    const t = transcript();
    const folder = path.join(world.claude, "projects", "proj", ID);
    put(path.join(folder, "tool-results", "x.txt"), "keep\n");
    const out = await remove(ID);
    expect(out.map((o) => `${o.agent}:${o.action}`).sort()).toEqual(["claude:deleted", "claude:left"]);
    expect(out.find((o) => o.action === "left")).toMatchObject({ target: folder });
    expect(fs.existsSync(t)).toBe(false);
    expect(fs.readFileSync(path.join(folder, "tool-results", "x.txt"), "utf8")).toBe("keep\n");
  });

  test("a session of an agent this cleanup does not handle is left, whatever file carries its id", async () => {
    const t = transcript();
    for (const agent_type of ["gemini", "cursor"]) {
      const out = await remove(ID, {}, { agent_type });
      expect(out).toEqual([expect.objectContaining({ agent: "other", action: "left", target: `${agent_type} files` })]);
    }
    expect(fs.existsSync(t)).toBe(true);
  });

  test("the agent the server names is the only one looked in", async () => {
    const t = transcript();
    const r = rollout();
    const out = await remove(ID, {}, { agent_type: "codex" });
    expect(out.map((o) => `${o.agent}:${o.action}`)).toEqual(["codex:deleted"]);
    expect(fs.existsSync(t)).toBe(true);
    expect(fs.existsSync(r)).toBe(false);
  });
});

describe("a file written after the session expired holds work the server never took", () => {
  test("it is left for good at the hard delete, a file from before the expiry goes", async () => {
    const expiredAt = Date.now() - 6 * RECENT_WRITE_MS;
    const after = transcript();
    fs.utimesSync(after, new Date(expiredAt + 1000), new Date(expiredAt + 1000));
    const before = rollout();
    fs.utimesSync(before, new Date(expiredAt - 2 * CLOCK_SKEW_MS), new Date(expiredAt - 2 * CLOCK_SKEW_MS));
    const out = await remove(ID, {}, { expired_at: expiredAt });
    expect(out).toEqual(expect.arrayContaining([
      expect.objectContaining({ agent: "claude", action: "left", reason: expect.stringContaining("after the session expired") }),
      expect.objectContaining({ agent: "codex", action: "deleted" }),
    ]));
    expect(fs.existsSync(after)).toBe(true);
    expect(fs.existsSync(before)).toBe(false);
  });

  test("a few minutes of clock skew count against the file: written just before the expiry still stays", async () => {
    const expiredAt = Date.now() - 6 * RECENT_WRITE_MS;
    const near = transcript();
    fs.utimesSync(near, new Date(expiredAt - CLOCK_SKEW_MS / 2), new Date(expiredAt - CLOCK_SKEW_MS / 2));
    expect(await remove(ID, {}, { expired_at: expiredAt })).toEqual([expect.objectContaining({ action: "left" })]);
    expect(fs.existsSync(near)).toBe(true);
  });
});

describe("a tombstone written before the server recorded the expiry time", () => {
  const deletedAt = Date.now() - 2 * RECENT_WRITE_MS;
  const bound = deletedAt - SERVER_GRACE_MS - PURGE_LAG_MS - CLOCK_SKEW_MS;
  const setMtime = (file: string, at: number) => fs.utimesSync(file, new Date(at), new Date(at));

  test("the bound comes from the delete time, a day of grace back: later writes stay, earlier ones go", async () => {
    const late = transcript();
    setMtime(late, deletedAt - SERVER_GRACE_MS + 60_000); // after the earliest the expiry could be
    const inLag = rollout();
    setMtime(inLag, deletedAt - SERVER_GRACE_MS - 60_000); // inside the lag the sweep may have had
    const out = await createRemover(deps()).remove(ID, { deleted_at: deletedAt });
    expect(out.map((o) => `${o.agent}:${o.action}`).sort()).toEqual(["claude:left", "codex:left"]);
    expect(out[0].reason).toContain("estimated from the delete time");
    expect(fs.existsSync(late) && fs.existsSync(inLag)).toBe(true);

    setMtime(late, bound - 60_000);
    setMtime(inLag, bound - 60_000);
    const gone = await createRemover(deps()).remove(ID, { deleted_at: deletedAt });
    expect(gone.map((o) => o.action)).toEqual(["deleted", "deleted"]);
  });

  test("a recorded expiry time wins over the delete time", () => {
    expect(writeCutoff({ expired_at: 1_000_000, deleted_at: 9_999_999_999 })).toEqual({ after: 1_000_000 - CLOCK_SKEW_MS, estimated: false });
    expect(writeCutoff({ deleted_at: 5_000_000_000 })).toEqual({ after: 5_000_000_000 - SERVER_GRACE_MS - PURGE_LAG_MS - CLOCK_SKEW_MS, estimated: true });
  });

  test("with neither time the file is left, and the outcome says the expiry is unknown", async () => {
    const t = transcript();
    const r = rollout();
    const out = await createRemover(deps()).remove(ID, {});
    expect(out).toEqual([expect.objectContaining({ agent: "claude", action: "left", reason: expect.stringContaining("expiry unknown") }), expect.objectContaining({ agent: "codex", action: "left", reason: expect.stringContaining("expiry unknown") })]);
    expect(fs.existsSync(t) && fs.existsSync(r)).toBe(true);
    expect(await createRemover(deps()).remove(ID)).toEqual(out);
  });
});

describe("a file a process holds open is never removed", () => {
  test("the Codex rollout and the Claude transcript are each checked, and a held one is busy", async () => {
    const t = transcript();
    const r = rollout();
    const asked: string[] = [];
    const out = await remove(ID, { isHeld: async (file) => (asked.push(file), file === r) });
    expect(asked.sort()).toEqual([t, r].sort());
    expect(out.map((o) => `${o.agent}:${o.action}`).sort()).toEqual(["claude:deleted", "codex:busy"]);
    expect(fs.existsSync(r)).toBe(true);
    expect(fs.existsSync(t)).toBe(false);
  });

  test("it is asked last: a symlink, a recent write or a running agent never reach it", async () => {
    const asked: string[] = [];
    const isHeld = async (file: string) => (asked.push(file), false);
    const recent = put(path.join(world.claude, "projects", "proj", `${ID}.jsonl`), "{}\n", null);
    expect((await remove(ID, { isHeld }, { expired_at: Date.now() + 3_600_000 }))[0]).toMatchObject({ action: "busy" });
    fs.rmSync(recent);
    const t = transcript();
    expect((await remove(ID, { isHeld, isRunning: () => true }))[0]).toMatchObject({ action: "busy" });
    expect(asked).toEqual([]);
    expect(fs.existsSync(t)).toBe(true);
  });
});
