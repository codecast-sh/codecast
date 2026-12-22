import { afterAll, beforeEach, describe, expect, test } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { TAIL_BYTES } from "./temporaryMessageTime.js";
import { CLOCK_SKEW_MS, RECENT_WRITE_MS, TRAILING_ROWS_MS, createRemover, isSafeSessionId, removeFile, writeCutoff, type FileDeps, type SessionInfo } from "./temporaryLocalFiles.js";

// Every agent directory here is a temp dir. No agent binary is ever run: the delete command is a stub.
const scratch = fs.mkdtempSync(path.join(os.tmpdir(), "temporary-files-"));
afterAll(() => fs.rmSync(scratch, { recursive: true, force: true }));

const ID = "11111111-2222-4333-8444-555555555555";
const OTHER = "99999999-8888-4777-8666-555555555555";
/** The conversation the server purged, and the one this machine's own record links every id to unless a test says otherwise. */
const CONV = "conv-purged";
const OLD = new Date(Date.now() - 2 * RECENT_WRITE_MS);

let n = 0;
let world: { claude: string; codex: string; outside: string; profiles: string };
beforeEach(() => {
  const root = path.join(scratch, `w${n++}`);
  world = { claude: path.join(root, ".claude"), codex: path.join(root, ".codex"), outside: path.join(root, "elsewhere"), profiles: path.join(root, "codex-accounts") };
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
  return { localConversation: () => ({ conversation: CONV }), claudeConfigDirs: () => [world.claude], codexHome: () => world.codex, codexProfilesDir: () => world.profiles, isRunning: () => false, isHeld: async () => false, opencodeRunning: async () => false, ...extra };
}
/** A session that expired after its files were last written (they are 20 minutes old), the way a recorded tombstone says so. */
const EXPIRED_AFTER_WRITES: SessionInfo = { expired_at: Date.now() - RECENT_WRITE_MS, conversation_id: CONV };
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

describe("a Claude config dir that cannot be read", () => {
  test("a transcript is not deleted while the search for config dirs is incomplete: the session waits", async () => {
    const t = transcript();
    const out = await remove(ID, { claudeDirsUnreadable: () => true });
    expect(out.map((o) => o.action)).toEqual(["busy"]);
    expect(fs.existsSync(t)).toBe(true);
    expect((await remove(ID, { claudeDirsUnreadable: () => false })).map((o) => o.action)).toEqual(["deleted"]);
  });

  test("an id that is not a UUID, so names no Claude file, is not held back by it", async () => {
    expect(await remove("ses_0123456789abcdefghijklmnop", { claudeDirsUnreadable: () => true, opencodeStores: () => [] })).not.toContainEqual(expect.objectContaining({ action: "busy", reason: expect.stringContaining("config dir") }));
  });
});

describe("a file goes only with proof it is the deleted session's own, and a missing answer leaves it", () => {
  const proof = (conversation: string | null | "unreadable") => ({ localConversation: () => (conversation === "unreadable" ? ("unreadable" as const) : { conversation }) });

  test("the machine's record names the same conversation the server purged: the files go", async () => {
    transcript();
    rollout();
    expect((await remove(ID, proof(CONV))).map((o) => o.action).sort()).toEqual(["deleted", "deleted"]);
  });

  test("the record links the id to another conversation (a kept or ordinary one took it): the files stay, for good", async () => {
    const t = transcript();
    const r = rollout();
    const out = await remove(ID, proof("conv-kept"));
    expect(out.map((o) => `${o.agent}:${o.action}`)).toEqual(["unknown:left"]);
    expect(out[0].reason).toContain("another conversation");
    expect(fs.existsSync(t) && fs.existsSync(r)).toBe(true);
  });

  test("the record has no entry for the id: the files stay, for good", async () => {
    const t = transcript();
    const r = rollout();
    const out = await remove(ID, proof(null));
    expect(out).toEqual([expect.objectContaining({ action: "left", reason: expect.stringContaining("no entry") })]);
    expect(fs.existsSync(t) && fs.existsSync(r)).toBe(true);
  });

  test("the record cannot be read: the session waits and is tried again", async () => {
    const t = transcript();
    expect(await remove(ID, proof("unreadable"))).toEqual([expect.objectContaining({ action: "busy", reason: expect.stringContaining("conversations.json") })]);
    expect(fs.existsSync(t)).toBe(true);
  });

  test("the server named no conversation (a tombstone from before it did): the files stay", async () => {
    const t = transcript();
    const out = await remove(ID, proof(CONV), { conversation_id: undefined });
    expect(out).toEqual([expect.objectContaining({ action: "left", reason: expect.stringContaining("names no conversation") })]);
    expect(fs.existsSync(t)).toBe(true);
  });

  test("a machine with no way to read the record proves nothing", async () => {
    const t = transcript();
    expect(await remove(ID, { localConversation: undefined })).toEqual([expect.objectContaining({ action: "left" })]);
    expect(fs.existsSync(t)).toBe(true);
  });

  test("an id with no file here is nothing to prove, whatever the record says", async () => {
    expect(await remove(ID, proof("conv-kept"))).toEqual([]);
    expect(await remove(ID, proof("unreadable"))).toEqual([]);
  });

  test("an unreadable folder still waits before the proof is asked", async () => {
    expect(await remove(ID, { ...proof("conv-kept"), claudeDirsUnreadable: () => true })).toEqual([expect.objectContaining({ action: "busy", reason: expect.stringContaining("config dir") })]);
  });
});

describe("a Claude that starts while lsof runs", () => {
  test("is seen by the running check asked again after lsof, and the transcript stays", async () => {
    const t = transcript();
    let asks = 0;
    // Not running when the session is first looked at and before lsof, running once lsof has answered (`claude --resume <id>` started in the meantime).
    const out = await remove(ID, { isRunning: () => ++asks >= 3, isHeld: async () => false });
    expect(out).toEqual([expect.objectContaining({ agent: "claude", action: "busy", reason: expect.stringContaining("started while the file was checked") })]);
    expect(asks).toBe(3);
    expect(fs.existsSync(t)).toBe(true);
  });

  test("a running check that fails after lsof counts as running", async () => {
    const t = transcript();
    let asks = 0;
    const out = await remove(ID, { isRunning: () => { if (++asks === 3) throw new Error("ps failed"); return false; } });
    expect(out).toEqual([expect.objectContaining({ action: "busy" })]);
    expect(fs.existsSync(t)).toBe(true);
  });
});

describe("symlinks are never followed", () => {
  test("a symlinked transcript is refused: the link and its target stay", async () => {
    const target = put(path.join(world.outside, "precious.jsonl"), "keep\n");
    const link = path.join(world.claude, "projects", "proj", `${ID}.jsonl`);
    fs.symlinkSync(target, link);
    const out = await remove(ID);
    expect(out).toEqual([expect.objectContaining({ agent: "claude", action: "refused", target: link, reason: "is a symlink, never followed" })]);
    expect(fs.lstatSync(link).isSymbolicLink()).toBe(true);
    expect(fs.readFileSync(target, "utf8")).toBe("keep\n");
  });

  test("a symlinked Codex rollout is refused too", async () => {
    const target = put(path.join(world.outside, "rollout.jsonl"), "keep\n");
    const link = path.join(world.codex, "sessions", "2026", "12", "21", `rollout-2026-12-21T10-00-00-${ID}.jsonl`);
    fs.symlinkSync(target, link);
    const out = await remove(ID);
    expect(out).toEqual([expect.objectContaining({ agent: "codex", action: "refused", target: link, reason: "is a symlink, never followed" })]);
    expect(fs.existsSync(target) && fs.lstatSync(link).isSymbolicLink()).toBe(true);
  });

  test("a project folder that links outside the agent directory is refused, its file untouched", async () => {
    const outsideProject = path.join(world.outside, "proj-elsewhere");
    const file = put(path.join(outsideProject, `${ID}.jsonl`), "keep\n");
    fs.symlinkSync(outsideProject, path.join(world.claude, "projects", "linked"));
    const out = await remove(ID);
    expect(out).toEqual([expect.objectContaining({ agent: "claude", action: "refused", target: path.join(world.claude, "projects", "linked", `${ID}.jsonl`), reason: "project folder is a symlink, never followed" })]);
    expect(fs.readFileSync(file, "utf8")).toBe("keep\n");
  });

  test("a projects dir that resolves outside the agent directory is refused", async () => {
    fs.rmSync(path.join(world.claude, "projects"), { recursive: true });
    const file = put(path.join(world.outside, "proj", `${ID}.jsonl`), "keep\n");
    fs.symlinkSync(world.outside, path.join(world.claude, "projects"));
    const out = await remove(ID);
    expect(out).toEqual([expect.objectContaining({ agent: "claude", action: "refused", target: path.join(world.claude, "projects"), reason: "projects is not a real directory inside the agent directory" })]);
    expect(fs.readFileSync(file, "utf8")).toBe("keep\n");
  });

  test("a Codex archived_sessions dir that is a symlink is refused the same way, its target untouched", async () => {
    const file = put(path.join(world.outside, `rollout-2026-12-21T10-00-00-${ID}.jsonl`), "keep\n");
    const archived = path.join(world.codex, "archived_sessions");
    fs.symlinkSync(world.outside, archived);
    expect(await remove(ID)).toEqual([expect.objectContaining({ agent: "codex", action: "refused", target: archived, reason: expect.stringContaining("never followed") })]);
    expect(fs.readFileSync(file, "utf8")).toBe("keep\n");
  });

  test("a Codex date folder that is a symlink is not entered: its rollout is neither found nor touched", async () => {
    const file = put(path.join(world.outside, `rollout-2026-12-21T10-00-00-${ID}.jsonl`), "keep\n");
    fs.symlinkSync(world.outside, path.join(world.codex, "sessions", "2026", "linked"));
    expect(await remove(ID)).toEqual([]);
    expect(fs.readFileSync(file, "utf8")).toBe("keep\n");
  });

  test("a Claude transcript that is a folder, not a file, is refused as such", async () => {
    const dir = path.join(world.claude, "projects", "proj", `${ID}.jsonl`);
    put(path.join(dir, "inner.txt"), "keep\n");
    expect(await remove(ID)).toEqual([expect.objectContaining({ agent: "claude", action: "refused", target: dir, reason: "is not a regular file" })]);
    expect(fs.readFileSync(path.join(dir, "inner.txt"), "utf8")).toBe("keep\n");
  });

  test("a file that is a regular file but resolves outside the agent directory is refused (what a swap between the lookup and the unlink would look like)", async () => {
    const file = put(path.join(world.outside, `${ID}.jsonl`), "keep\n");
    const ctx = { now: Date.now(), cutoff: { after: Date.now() - 3_600_000 }, sessionId: ID, isHeld: async () => false, isRunning: () => false };
    expect(await removeFile(world.claude, file, "claude", ctx)).toEqual(expect.objectContaining({ action: "refused", reason: "resolves outside the agent directory" }));
    expect(fs.readFileSync(file, "utf8")).toBe("keep\n");
  });

  test("a Codex sessions dir that resolves outside the codex home is not walked, and the refusal is logged like Claude's", async () => {
    fs.rmSync(path.join(world.codex, "sessions"), { recursive: true });
    const file = put(path.join(world.outside, `rollout-2026-12-21T10-00-00-${ID}.jsonl`), "keep\n");
    fs.symlinkSync(world.outside, path.join(world.codex, "sessions"));
    expect(await remove(ID)).toEqual([expect.objectContaining({ agent: "codex", action: "refused", target: path.join(world.codex, "sessions"), reason: expect.stringContaining("never followed") })]);
    expect(fs.readFileSync(file, "utf8")).toBe("keep\n");
    expect(fs.lstatSync(path.join(world.codex, "sessions")).isSymbolicLink()).toBe(true);
  });

  test("a Codex sessions dir that is not there says nothing", async () => {
    fs.rmSync(path.join(world.codex, "sessions"), { recursive: true });
    expect(await remove(ID)).toEqual([]);
  });

  test("a plain file name that is not a UUID is refused for Claude, and its file stays", async () => {
    const file = put(path.join(world.claude, "projects", "proj", "notes.jsonl"), "keep\n");
    for (const id of ["notes", "stub-0123", "1111-2222"]) {
      expect(await remove(id)).toEqual([expect.objectContaining({ agent: "unknown", action: "refused", reason: expect.stringContaining("neither a UUID nor an OpenCode") })]);
    }
    expect(fs.readFileSync(file, "utf8")).toBe("keep\n");
  });

  test("an id that is a path is refused before any lookup", async () => {
    const file = put(path.join(world.outside, "x.jsonl"), "keep\n");
    for (const id of ["../elsewhere/x", "a/b", "..", "a..b", "", `${ID}\0`]) {
      expect(isSafeSessionId(id)).toBe(false);
      expect(await remove(id)).toEqual([expect.objectContaining({ action: "refused", reason: "the id is not a plain file name" })]);
    }
    expect(fs.existsSync(file)).toBe(true);
  });
});

// A folder that exists and cannot be read is not "no file": its files may be the session's. chmod 000 makes that without root.
const asRoot = process.getuid?.() === 0;
/** Run with `dirs` unreadable. List the deepest first: a locked parent hides its children from chmod. Always unlocked again, parents first. */
const locked = async <T>(dirs: string[], run: () => Promise<T>): Promise<T> => {
  const done: string[] = [];
  try {
    for (const d of dirs) { fs.chmodSync(d, 0o000); done.push(d); }
    return await run();
  } finally {
    for (const d of done.reverse()) fs.chmodSync(d, 0o700);
  }
};

describe.skipIf(asRoot)("a folder that exists and cannot be read is busy, never 'no local file'", () => {
  const BUSY = (agent: string, target?: string) => expect.objectContaining({ agent, action: "busy", ...(target ? { target } : {}), reason: expect.stringContaining("cannot be read") });

  test("a Claude project folder: the transcript may be in it", async () => {
    const t = transcript();
    const proj = path.dirname(t);
    expect(await locked([proj], () => remove(ID))).toEqual([BUSY("claude", t)]);
    expect(fs.existsSync(t)).toBe(true);
    expect(await remove(ID)).toEqual([expect.objectContaining({ agent: "claude", action: "deleted" })]);
  });

  test("Claude's projects folder, and the agent root above it", async () => {
    const t = transcript();
    const projects = path.join(world.claude, "projects");
    expect(await locked([projects], () => remove(ID))).toEqual([BUSY("claude", projects)]);
    expect(await locked([world.claude], () => remove(ID))).toEqual([BUSY("claude")]);
    expect(fs.existsSync(t)).toBe(true);
  });

  test("a Claude config dir that is not there is nothing, as before", async () => {
    expect(await remove(ID, { claudeConfigDirs: () => [path.join(world.outside, "no-such-dir")] })).toEqual([]);
  });

  test("a Codex sessions folder, a date folder inside it, and the codex home", async () => {
    const r = rollout();
    const sessions = path.join(world.codex, "sessions");
    const day = path.dirname(r);
    expect(await locked([sessions], () => remove(ID))).toEqual([BUSY("codex", sessions)]);
    expect(await locked([day, path.join(sessions, "2026")], () => remove(ID))).toEqual([BUSY("codex")]);
    const home = await locked([world.codex], () => remove(ID)); // both of its folders are behind it
    expect(home.length).toBeGreaterThan(0);
    for (const o of home) expect(o).toEqual(BUSY("codex"));
    expect(fs.existsSync(r)).toBe(true);
    expect(await remove(ID)).toEqual([expect.objectContaining({ agent: "codex", action: "deleted" })]);
  });

  test("an archived_sessions folder that cannot be read counts too", async () => {
    const archived = path.join(world.codex, "archived_sessions");
    fs.mkdirSync(archived);
    expect(await locked([archived], () => remove(ID))).toEqual([BUSY("codex", archived)]);
  });

  test("a Codex home that is not there is nothing", async () => {
    expect(await remove(ID, { codexHome: () => path.join(world.outside, "no-codex") })).toEqual([]);
  });

  test("a transcript inside a folder that cannot be read is busy when removeFile meets it", async () => {
    const t = transcript();
    const ctx = { now: Date.now(), cutoff: { after: Date.now() - 3_600_000 }, sessionId: ID, isHeld: async () => false, isRunning: () => false };
    const out = await locked([path.dirname(t)], () => removeFile(world.claude, t, "claude", ctx));
    expect(out).toEqual(expect.objectContaining({ action: "busy", reason: expect.stringContaining("cannot be inspected") }));
    expect(fs.existsSync(t)).toBe(true);
  });

  test("a folder that closes while lsof runs keeps the file: the second look cannot read it", async () => {
    const t = transcript();
    const out = await remove(ID, { isHeld: async (file) => { fs.chmodSync(path.dirname(file), 0o000); return false; } }).finally(() => fs.chmodSync(path.dirname(t), 0o700));
    expect(out).toEqual([expect.objectContaining({ agent: "claude", action: "busy" })]);
    expect(fs.existsSync(t)).toBe(true);
  });

  test("a file the unlink cannot remove is busy and tried again, and the outcome says so", async () => {
    const t = transcript();
    const dir = path.dirname(t);
    fs.chmodSync(dir, 0o500);
    try {
      expect(await remove(ID)).toEqual([expect.objectContaining({ agent: "claude", action: "busy", reason: expect.stringContaining("EACCES") })]);
    } finally { fs.chmodSync(dir, 0o700); }
    expect(fs.existsSync(t)).toBe(true);
  });

  test("an agent root behind a folder that cannot be read is busy: the lookup cannot say there is nothing", async () => {
    const parent = path.join(world.outside, "locked-parent");
    fs.mkdirSync(path.join(parent, ".claude"), { recursive: true });
    expect(await locked([parent], () => remove(ID, { claudeConfigDirs: () => [path.join(parent, ".claude")] }))).toEqual([BUSY("claude")]);
  });

  test("a Codex home behind a folder that cannot be read is busy", async () => {
    const parent = path.join(world.outside, "locked-home");
    fs.mkdirSync(path.join(parent, ".codex", "sessions"), { recursive: true });
    const out = await locked([parent], () => remove(ID, { codexHome: () => path.join(parent, ".codex") }));
    expect(out.length).toBeGreaterThan(0);
    for (const o of out) expect(o).toEqual(BUSY("codex"));
  });

  test("one unreadable folder does not stop the rest: the readable transcript still goes", async () => {
    const second = path.join(world.claude, "projects", "second");
    const t = put(path.join(second, `${ID}.jsonl`));
    const blocked = path.join(world.claude, "projects", "blocked");
    fs.mkdirSync(blocked);
    const out = await locked([blocked], () => remove(ID));
    expect(out.map((o) => `${o.agent}:${o.action}`).sort()).toEqual(["claude:busy", "claude:deleted"].sort());
    expect(fs.existsSync(t)).toBe(false);
  });
});

describe("a Codex walk that stops at its file limit is busy: the rollout may be past it", () => {
  test("the limit is reached before the rollout is found, and the session is tried again", async () => {
    const r = rollout();
    for (let i = 0; i < 5; i++) put(path.join(world.codex, "sessions", "2026", "12", "21", `rollout-2026-12-21T09-00-0${i}-${OTHER.replace(/.$/, String(i))}.jsonl`));
    const out = await remove(ID, { maxWalkFiles: 3 });
    expect(out).toEqual(expect.arrayContaining([expect.objectContaining({ agent: "codex", action: "busy", reason: expect.stringContaining("file limit") })]));
    expect(fs.existsSync(r)).toBe(true);
  });

  test("a walk within the limit is complete: nothing is busy", async () => {
    rollout();
    expect(await remove(ID, { maxWalkFiles: 100 })).toEqual([expect.objectContaining({ action: "deleted" })]);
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
    expect(asked).toEqual([ID, ID, ID]); // before anything is decided, before lsof and after it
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

  test("a session of an agent this cleanup does not handle says so, and its files are left", async () => {
    for (const agent_type of ["gemini", "cursor"]) {
      expect(await remove(ID, {}, { agent_type })).toEqual([expect.objectContaining({ agent: "other", action: "left", target: `${agent_type} files` })]);
      expect(await remove("not-a-uuid", {}, { agent_type })).toEqual([expect.objectContaining({ agent: "other", action: "left" })]);
    }
  });

  test("a session that switched from Claude to Codex loses both files, whichever agent the server names", async () => {
    for (const agent_type of ["codex", "claude_code", "opencode"]) {
      const t = transcript();
      const r = rollout();
      const out = await remove(ID, {}, { agent_type });
      expect(out.map((o) => `${o.agent}:${o.action}`).sort()).toEqual(["claude:deleted", "codex:deleted"]);
      expect(fs.existsSync(t) || fs.existsSync(r)).toBe(false);
    }
  });

  test("an unhandled agent's session still loses a Claude transcript it left behind, and the log names the other agent", async () => {
    const t = transcript();
    const out = await remove(ID, {}, { agent_type: "gemini" });
    expect(out.map((o) => `${o.agent}:${o.action}`).sort()).toEqual(["claude:deleted", "other:left"]);
    expect(fs.existsSync(t)).toBe(false);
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
  // The delete time is no stand-in for it: a purge that runs days late would put a file written well after the expiry before an estimated bound.
  const deletedAt = Date.now() - 2 * RECENT_WRITE_MS;
  const setMtime = (file: string, at: number) => fs.utimesSync(file, new Date(at), new Date(at));

  test("the files are left however old they are, with only a delete time", async () => {
    const old = transcript();
    setMtime(old, deletedAt - 30 * 24 * 3_600_000);
    const rolled = rollout();
    setMtime(rolled, deletedAt - 30 * 24 * 3_600_000);
    const out = await createRemover(deps()).remove(ID, { conversation_id: CONV, deleted_at: deletedAt });
    expect(out.map((o) => `${o.agent}:${o.action}`).sort()).toEqual(["claude:left", "codex:left"]);
    expect(out[0].reason).toContain("expiry unknown");
    expect(fs.existsSync(old) && fs.existsSync(rolled)).toBe(true);
  });

  test("a purge three days after the expiry does not delete a file written two hours after the expiry", async () => {
    const expiredAt = Date.now() - 4 * 24 * 3_600_000;
    const late = transcript();
    setMtime(late, expiredAt + 2 * 3_600_000);
    expect(await createRemover(deps()).remove(ID, { conversation_id: CONV, deleted_at: expiredAt + 3 * 24 * 3_600_000 })).toEqual([expect.objectContaining({ action: "left", reason: expect.stringContaining("expiry unknown") })]);
    expect(fs.existsSync(late)).toBe(true);
    // The same file with the expiry recorded is left too, since it was written after it.
    expect(await createRemover(deps()).remove(ID, { conversation_id: CONV, expired_at: expiredAt, deleted_at: expiredAt + 3 * 24 * 3_600_000 })).toEqual([expect.objectContaining({ action: "left", reason: expect.stringContaining("written after the session expired") })]);
  });

  test("a recorded expiry time is the only bound, whatever the delete time says", () => {
    expect(writeCutoff({ expired_at: 1_000_000, deleted_at: 9_999_999_999 })).toEqual({ after: 1_000_000 - CLOCK_SKEW_MS });
    expect(writeCutoff({ deleted_at: 5_000_000_000 })).toBeNull();
  });

  test("with neither time the file is left, and the outcome says the expiry is unknown", async () => {
    const t = transcript();
    const r = rollout();
    const out = await createRemover(deps()).remove(ID, { conversation_id: CONV });
    expect(out).toEqual([expect.objectContaining({ agent: "claude", action: "left", reason: expect.stringContaining("expiry unknown") }), expect.objectContaining({ agent: "codex", action: "left", reason: expect.stringContaining("expiry unknown") })]);
    expect(fs.existsSync(t) && fs.existsSync(r)).toBe(true);
    expect(await createRemover(deps()).remove(ID, { conversation_id: CONV })).toEqual(out);
  });
});

describe("what happens while the checks run is looked at again right before the unlink", () => {
  test("a write that lands while lsof runs keeps the file: the size and the time differ", async () => {
    const t = transcript();
    const out = await remove(ID, { isHeld: async (file) => { fs.appendFileSync(file, "{\"type\":\"user\"}\n"); return false; } });
    expect(out).toEqual([expect.objectContaining({ agent: "claude", action: "busy", reason: expect.stringContaining("changed") })]);
    expect(fs.existsSync(t)).toBe(true);
  });

  test("a touch that changes only the modified time keeps it", async () => {
    const t = transcript();
    const later = new Date(Date.now() - RECENT_WRITE_MS - 60_000);
    const out = await remove(ID, { isHeld: async (file) => { fs.utimesSync(file, later, later); return false; } });
    expect(out).toEqual([expect.objectContaining({ action: "busy" })]);
    expect(fs.existsSync(t)).toBe(true);
  });

  test("a file swapped for another one (a new inode) keeps it, even with the same size and time", async () => {
    const t = transcript();
    const out = await remove(ID, { isHeld: async (file) => { const copy = `${file}.new`; fs.copyFileSync(file, copy); fs.utimesSync(copy, fs.statSync(file).mtime, fs.statSync(file).mtime); fs.renameSync(copy, file); return false; } });
    expect(out).toEqual([expect.objectContaining({ action: "busy" })]);
    expect(fs.existsSync(t)).toBe(true);
  });

  test("a symlink put in place of the file keeps it, and its target stays", async () => {
    const t = transcript();
    const target = put(path.join(world.outside, "precious.jsonl"), "keep\n");
    const out = await remove(ID, { isHeld: async (file) => { fs.rmSync(file); fs.symlinkSync(target, file); return false; } });
    expect(out).toEqual([expect.objectContaining({ action: "busy" })]);
    expect(fs.lstatSync(t).isSymbolicLink()).toBe(true);
    expect(fs.readFileSync(target, "utf8")).toBe("keep\n");
  });

  test("an agent that starts while the checks run keeps the file: the running check is asked again before lsof, which then never runs", async () => {
    const t = transcript();
    const r = rollout();
    let asked = 0;
    let lsofRan = 0;
    const out = await remove(ID, { isRunning: () => ++asked > 1, isHeld: async () => (lsofRan++, false) });
    expect(out.map((o) => `${o.agent}:${o.action}`).sort()).toEqual(["claude:busy", "codex:busy"]);
    expect(lsofRan).toBe(0);
    expect(fs.existsSync(t) && fs.existsSync(r)).toBe(true);
  });

  test("a running check that fails the second time keeps the file", async () => {
    const t = transcript();
    let asked = 0;
    const out = await remove(ID, { isRunning: () => { if (++asked > 1) throw new Error("ps failed"); return false; } });
    expect(out).toEqual([expect.objectContaining({ action: "busy" })]);
    expect(fs.existsSync(t)).toBe(true);
  });

  test("a file that is gone by then is nothing to remove, and nothing else is touched", async () => {
    const t = transcript();
    const other = transcript(OTHER);
    const out = await remove(ID, { isHeld: async (file) => { fs.rmSync(file); return false; } });
    expect(out).toEqual([]);
    expect(fs.existsSync(t)).toBe(false);
    expect(fs.existsSync(other)).toBe(true);
  });

  test("with nothing changed it is removed, and the order is: running, held (lsof, the slow one), running again, the same file, unlink", async () => {
    const t = transcript();
    const order: string[] = [];
    const out = await remove(ID, { isRunning: () => (order.push("running"), false), isHeld: async () => (order.push("held"), false) });
    expect(out).toEqual([expect.objectContaining({ action: "deleted" })]);
    expect(order).toEqual(["running", "running", "held", "running"]);
    expect(fs.existsSync(t)).toBe(false);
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

describe("the last message decides whether the file holds work the server never took", () => {
  const expiredAt = Date.now() - 6 * RECENT_WRITE_MS;
  const iso = (at: number) => new Date(at).toISOString();
  const lines = (...rows: object[]) => rows.map((r) => JSON.stringify(r)).join("\n") + "\n";
  const claudeRows = (messageAt: number, trailingAt: number) => lines(
    { type: "user", timestamp: iso(messageAt - 2000), message: { role: "user", content: "hi" } },
    { type: "assistant", timestamp: iso(messageAt), message: { role: "assistant", content: "hello" } },
    { type: "last-prompt", timestamp: iso(trailingAt), lastPrompt: "hi" },
    { type: "summary", summary: "greeting", leafUuid: "x" },
    { type: "cost-state", timestamp: iso(trailingAt) },
  );
  const codexRows = (messageAt: number, trailingAt: number) => lines(
    { timestamp: iso(messageAt - 1000), type: "session_meta", payload: { id: ID } },
    { timestamp: iso(messageAt), type: "response_item", payload: { type: "message", role: "assistant", content: [{ type: "output_text", text: "hello" }] } },
    { timestamp: iso(trailingAt), type: "event_msg", payload: { type: "token_count" } },
    { timestamp: iso(trailingAt), type: "turn_context", payload: { model: "x" } },
  );
  // Both files carry an mtime after the expiry (20 minutes old against an expiry an hour back), the way a file touched on exit does.
  const fileOf = (kind: "claude" | "codex", text: string) => kind === "claude" ? put(path.join(world.claude, "projects", "proj", `${ID}.jsonl`), text) : put(path.join(world.codex, "sessions", "2026", "12", "21", `rollout-2026-12-21T10-00-00-${ID}.jsonl`), text);
  const rowsOf = { claude: claudeRows, codex: codexRows };

  for (const kind of ["claude", "codex"] as const) {
    test(`${kind}: a trailing row with no message written after the expiry does not keep the file`, async () => {
      const file = fileOf(kind, rowsOf[kind](expiredAt - 2 * CLOCK_SKEW_MS, expiredAt + 60_000));
      expect(fs.statSync(file).mtimeMs).toBeGreaterThan(expiredAt);
      expect(await remove(ID, {}, { expired_at: expiredAt })).toEqual([expect.objectContaining({ agent: kind, action: "deleted" })]);
      expect(fs.existsSync(file)).toBe(false);
    });

    test(`${kind}: a message written after the expiry keeps the file`, async () => {
      const file = fileOf(kind, rowsOf[kind](expiredAt + 60_000, expiredAt + 120_000));
      expect(await remove(ID, {}, { expired_at: expiredAt })).toEqual([expect.objectContaining({ agent: kind, action: "left", reason: expect.stringContaining("after the session expired") })]);
      expect(fs.existsSync(file)).toBe(true);
    });

    test(`${kind}: a message within the clock skew of the expiry still keeps the file`, async () => {
      const file = fileOf(kind, rowsOf[kind](expiredAt - CLOCK_SKEW_MS / 2, expiredAt + 60_000));
      expect(await remove(ID, {}, { expired_at: expiredAt })).toEqual([expect.objectContaining({ agent: kind, action: "left" })]);
      expect(fs.existsSync(file)).toBe(true);
    });

    test(`${kind}: a file with no readable message timestamp is judged by its mtime`, async () => {
      const file = fileOf(kind, lines({ type: "cost-state" }, { timestamp: "not a date", type: kind === "claude" ? "user" : "response_item" }));
      expect(await remove(ID, {}, { expired_at: expiredAt })).toEqual([expect.objectContaining({ agent: kind, action: "left" })]);
      fs.utimesSync(file, new Date(expiredAt - 2 * CLOCK_SKEW_MS), new Date(expiredAt - 2 * CLOCK_SKEW_MS));
      expect(await remove(ID, {}, { expired_at: expiredAt })).toEqual([expect.objectContaining({ agent: kind, action: "deleted" })]);
    });
  }

  test("a prompt queued after the expiry, a row of a type nobody knows and a half-written last row keep the file, for Claude", async () => {
    const early = { type: "user", timestamp: iso(expiredAt - 2 * CLOCK_SKEW_MS), message: { content: "hi" } };
    const cases: [string, string][] = [
      ["a queued prompt", lines(early, { type: "attachment", attachment: { type: "queued_command", prompt: "next" }, timestamp: iso(expiredAt + 60_000) })],
      ["an unknown row type", lines(early, { type: "brand-new-row", timestamp: iso(expiredAt + 60_000) })],
      ["a half-written last row", lines(early) + '{"type":"assistant","timestamp":"2026-12-2'],
      ["a counted row with no timestamp", lines(early, { type: "assistant", message: {} })],
    ];
    for (const [name, text] of cases) {
      const file = fileOf("claude", text);
      expect(await remove(ID, {}, { expired_at: expiredAt }), name).toEqual([expect.objectContaining({ agent: "claude", action: "left" })]);
      expect(fs.existsSync(file), name).toBe(true);
    }
  });

  test("a response item of a kind nobody knows and a failed task_complete after the expiry keep the file, for Codex", async () => {
    const early = { timestamp: iso(expiredAt - 2 * CLOCK_SKEW_MS), type: "response_item", payload: { type: "message", role: "user", content: [] } };
    for (const row of [{ timestamp: iso(expiredAt + 60_000), type: "compacted", payload: {} }, { timestamp: iso(expiredAt + 60_000), type: "event_msg", payload: { type: "task_complete", error: { message: "x" } } }]) {
      const file = fileOf("codex", lines(early, row));
      expect(await remove(ID, {}, { expired_at: expiredAt })).toEqual([expect.objectContaining({ agent: "codex", action: "left" })]);
      expect(fs.existsSync(file)).toBe(true);
    }
  });

  test("only the end of a long file is read: a cut row at the window's start is skipped, and the last message in the window decides", async () => {
    const filler = lines({ type: "user", timestamp: iso(expiredAt - 2 * CLOCK_SKEW_MS), message: { content: "x".repeat(1000) } }).repeat(5000);
    const file = fileOf("claude", filler + claudeRows(expiredAt + 60_000, expiredAt + 90_000));
    expect(fs.statSync(file).size).toBeGreaterThan(TAIL_BYTES);
    expect(await remove(ID, {}, { expired_at: expiredAt })).toEqual([expect.objectContaining({ action: "left" })]);
  });
});

describe("Delete now soon after a message: the last message the server held bounds what a file may hold", () => {
  // The expiry is the server's clock, 12 minutes back, so a file written 20 minutes ago is quiet. The file's rows are the machine's clock.
  const expiredAt = Date.now() - 12 * 60_000;
  const lastMessage = expiredAt - 60_000;
  const iso = (at: number) => new Date(at).toISOString();
  const lines = (...rows: object[]) => rows.map((r) => JSON.stringify(r)).join("\n") + "\n";
  const user = (at: number) => ({ type: "user", timestamp: iso(at), message: { role: "user", content: "hi" } });
  const trailing = (at: number) => ({ type: "token-usage-row", timestamp: iso(at) }); // a type nobody listed, with a time: it counts by that time
  const claudeFile = (...rows: object[]) => put(path.join(world.claude, "projects", "proj", `${ID}.jsonl`), lines(...rows));

  test("a session deleted a minute after its last message is cleaned up: the rows after the message are inside the allowance", async () => {
    const file = claudeFile(user(lastMessage), trailing(lastMessage + 30_000));
    // Without the time of the last message the file is newer than the expiry less its skew: left, as before.
    expect(await remove(ID, {}, { expired_at: expiredAt })).toEqual([expect.objectContaining({ action: "left", reason: expect.stringContaining("written after the session expired") })]);
    expect(fs.existsSync(file)).toBe(true);
    expect(await remove(ID, {}, { expired_at: expiredAt, last_message_at: lastMessage })).toEqual([expect.objectContaining({ action: "deleted" })]);
    expect(fs.existsSync(file)).toBe(false);
  });

  test("a message after the last one the server held, past the allowance, keeps the file, and the log says which message", async () => {
    const file = claudeFile(user(lastMessage), user(lastMessage + TRAILING_ROWS_MS + 1_000));
    const out = await remove(ID, {}, { expired_at: expiredAt, last_message_at: lastMessage });
    expect(out).toEqual([expect.objectContaining({ action: "left", reason: expect.stringContaining("newer than the last one the server held") })]);
    expect(fs.existsSync(file)).toBe(true);
  });

  test("a row after the expiry is always left, however close to the last message", async () => {
    const file = claudeFile(user(expiredAt - 10_000), trailing(expiredAt + 30_000));
    expect(await remove(ID, {}, { expired_at: expiredAt, last_message_at: expiredAt - 10_000 })).toEqual([expect.objectContaining({ action: "left" })]);
    expect(fs.existsSync(file)).toBe(true);
  });

  test("work written offline before the expiry, past what the server took, is left: the expiry less skew is no floor under the last message", async () => {
    const old = expiredAt - 2 * 60 * 60_000;
    const offline = expiredAt - 30 * 60_000; // 30 minutes of work the server never took, and well before the expiry
    const file = claudeFile(user(old), user(offline));
    expect(await remove(ID, {}, { expired_at: expiredAt, last_message_at: old })).toEqual([expect.objectContaining({ action: "left", reason: expect.stringContaining("newer than the last one the server held") })]);
    expect(fs.existsSync(file)).toBe(true);
  });

  test("an ordinary session is still cleaned up: its rows after the last message come within the allowance", async () => {
    const last = expiredAt - 2 * 60 * 60_000;
    const file = claudeFile(user(last), user(last + TRAILING_ROWS_MS - 1_000));
    expect((await remove(ID, {}, { expired_at: expiredAt, last_message_at: last })).map((o) => o.action)).toEqual(["deleted"]);
    expect(fs.existsSync(file)).toBe(false);
  });

  test("the bound: the last message plus the allowance, never past the expiry, and the expiry less skew alone without the field", () => {
    const base = expiredAt - CLOCK_SKEW_MS;
    expect(writeCutoff({ expired_at: expiredAt })).toEqual({ after: base });
    expect(writeCutoff({ expired_at: expiredAt, last_message_at: expiredAt - 4 * 60_000 })).toEqual({ after: expiredAt - 4 * 60_000 + TRAILING_ROWS_MS, lastMessage: true });
    expect(writeCutoff({ expired_at: expiredAt, last_message_at: lastMessage })).toEqual({ after: expiredAt, lastMessage: true });
    expect(writeCutoff({ expired_at: expiredAt, last_message_at: expiredAt + 60_000 })).toEqual({ after: expiredAt, lastMessage: true });
    // An old last message sets the bound by itself, below the expiry less skew.
    const old = expiredAt - 3 * 60 * 60_000;
    expect(writeCutoff({ expired_at: expiredAt, last_message_at: old })).toEqual({ after: old + TRAILING_ROWS_MS, lastMessage: true });
    expect(writeCutoff({ expired_at: expiredAt, last_message_at: Number.NaN })).toEqual({ after: base });
    // Without an expiry the field is no bound at all: nothing can be named, and the file is left.
    expect(writeCutoff({ deleted_at: 5_000_000_000, last_message_at: 4_999_000_000 })).toBeNull();
  });
});

describe("a Codex profile's home holds copies of a thread, and they go like the machine's", () => {
  const profileRollout = (name: string, id = ID) => put(path.join(world.profiles, name, "sessions", "2026", "12", "21", `rollout-2026-12-21T10-00-00-${id}.jsonl`));

  test("a copy in a profile home goes with the machine home's, and each has its own line", async () => {
    const machine = rollout();
    const work = profileRollout("work");
    const home = profileRollout("home");
    const out = await remove(ID);
    expect(out.map((o) => `${o.agent}:${o.action}:${o.target}`).sort()).toEqual([`codex:deleted:${machine}`, `codex:deleted:${work}`, `codex:deleted:${home}`].sort());
    expect([machine, work, home].some((f) => fs.existsSync(f))).toBe(false);
  });

  test("a copy only a profile home holds is found and deleted", async () => {
    const work = profileRollout("work");
    expect(await remove(ID)).toEqual([expect.objectContaining({ agent: "codex", action: "deleted", target: work })]);
  });

  test("every check applies to it: a recent write waits, a message after the expiry stays, a holder waits, and the machine's copy still goes", async () => {
    const machine = rollout();
    const recent = put(path.join(world.profiles, "recent", "sessions", `rollout-2026-12-21T10-00-00-${ID}.jsonl`), "{}\n", null);
    const out = await remove(ID, {}, { expired_at: Date.now() + 3_600_000 }); // the expiry is ahead, so only the recent write holds it
    expect(out).toEqual(expect.arrayContaining([expect.objectContaining({ action: "deleted", target: machine }), expect.objectContaining({ action: "busy", target: recent, reason: "written a moment ago" })]));
    expect(fs.existsSync(recent)).toBe(true);
    const held = profileRollout("held");
    fs.rmSync(recent);
    const heldOut = await remove(ID, { isHeld: async (file) => file === held });
    expect(heldOut).toEqual([expect.objectContaining({ action: "busy", target: held, reason: expect.stringContaining("holds it open") })]);
    expect(fs.existsSync(held)).toBe(true);
    const late = put(path.join(world.profiles, "late", "sessions", `rollout-2026-12-21T10-00-00-${ID}.jsonl`), `${JSON.stringify({ timestamp: new Date().toISOString(), type: "response_item", payload: { type: "message", role: "user", content: [] } })}\n`);
    fs.rmSync(held);
    expect(await remove(ID)).toEqual([expect.objectContaining({ action: "left", target: late, reason: expect.stringContaining("written after the session expired") })]);
  });

  test("a running agent for the session holds the profile copies too", async () => {
    const work = profileRollout("work");
    expect(await remove(ID, { isRunning: () => true })).toEqual([expect.objectContaining({ action: "busy" })]);
    expect(fs.existsSync(work)).toBe(true);
  });

  test("a profile home that is a symlink is refused and its target stays, a profile folder that is not there is nothing", async () => {
    const outside = put(path.join(world.outside, "sessions", `rollout-2026-12-21T10-00-00-${ID}.jsonl`), "keep\n");
    fs.mkdirSync(world.profiles, { recursive: true });
    fs.symlinkSync(world.outside, path.join(world.profiles, "linked"));
    expect(await remove(ID)).toEqual([expect.objectContaining({ agent: "codex", action: "refused", target: path.join(world.profiles, "linked"), reason: expect.stringContaining("symlink") })]);
    expect(fs.readFileSync(outside, "utf8")).toBe("keep\n");
    fs.rmSync(world.profiles, { recursive: true });
    expect(await remove(ID)).toEqual([]);
  });

  test("the same home reached twice (CODEX_HOME names a profile's folder) is dealt with once", async () => {
    const work = profileRollout("work");
    const out = await remove(ID, { codexHome: () => path.join(world.profiles, "work") });
    expect(out).toEqual([expect.objectContaining({ action: "deleted", target: work })]);
  });

  test("a profile home that cannot be read keeps the session busy: a copy may be behind it", async () => {
    const work = profileRollout("work");
    const sessions = path.dirname(path.dirname(path.dirname(path.dirname(work))));
    if (process.getuid?.() !== 0) {
      const out = await locked([sessions], () => remove(ID));
      expect(out.length).toBeGreaterThan(0);
      for (const o of out) expect(o).toMatchObject({ agent: "codex", action: "busy" });
      expect(fs.existsSync(work)).toBe(true);
    }
  });

  test.skipIf(process.getuid?.() === 0)("a folder of profiles that cannot be listed, or cannot even be looked at, is busy and not ignored", async () => {
    const machine = rollout();
    fs.mkdirSync(path.join(world.profiles, "work"), { recursive: true });
    // Looked at but not listed (temporaryLookup.ts, the readdir): the folder exists and its mode lets nobody read it.
    const listed = await locked([world.profiles], () => remove(ID));
    expect(listed).toContainEqual(expect.objectContaining({ agent: "codex", action: "busy", target: world.profiles }));
    expect(fs.existsSync(machine)).toBe(false); // the machine's own copy goes, and the busy note makes the session come back for what a profile may hold
    // Not even looked at (the lstat): the folder above it cannot be searched.
    const above = path.join(path.dirname(world.profiles), "above");
    const behind = path.join(above, "codex-accounts");
    fs.mkdirSync(behind, { recursive: true });
    const unseen = await locked([above], () => remove(ID, { codexProfilesDir: () => behind }));
    expect(unseen).toContainEqual(expect.objectContaining({ agent: "codex", action: "busy", target: behind }));
  });
});
