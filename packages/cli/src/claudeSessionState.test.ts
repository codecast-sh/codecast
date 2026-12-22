import { afterAll, beforeEach, describe, expect, test } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { claudeSessionProcessAlive, claudeSessionProcessState, type ProcessProbe } from "./claudeSessionAlive.js";

const scratch = fs.mkdtempSync(path.join(os.tmpdir(), "claude-session-state-"));
afterAll(() => fs.rmSync(scratch, { recursive: true, force: true }));

const ID = "11111111-2222-4333-8444-555555555555";
let dir: string;
let n = 0;
beforeEach(() => { dir = path.join(scratch, `sessions${n++}`); });
const reg = (pid: number, body: unknown = { pid, sessionId: ID }) => { fs.mkdirSync(dir, { recursive: true }); fs.writeFileSync(path.join(dir, `${pid}.json`), typeof body === "string" ? body : JSON.stringify(body)); };
const probe = (alive: number[], start: string | null = null): ProcessProbe => ({ alive: (pid) => alive.includes(pid), startOf: () => start });

describe("the strict answer for the cleanup: only a folder that is not there means no process", () => {
  test("no sessions folder is no process, an empty one too", () => {
    expect(claudeSessionProcessState(dir, ID, probe([]))).toBe("none");
    fs.mkdirSync(dir, { recursive: true });
    expect(claudeSessionProcessState(dir, ID, probe([]))).toBe("none");
  });

  test("a live process registered for the session is alive, a dead one or another session's is none", () => {
    reg(100);
    reg(200, { pid: 200, sessionId: "99999999-8888-4777-8666-555555555555" });
    expect(claudeSessionProcessState(dir, ID, probe([100]))).toBe("alive");
    expect(claudeSessionProcessState(dir, ID, probe([200]))).toBe("none");
    expect(claudeSessionProcessState(dir, ID, probe([]))).toBe("none");
  });

  test("a live process whose registration names no session is unknown, since it may be the session's", () => {
    reg(300, { pid: 300 });
    reg(301, { pid: 301, sessionId: 5 });
    reg(302, { pid: 302, sessionId: null });
    expect(claudeSessionProcessState(dir, ID, probe([300]))).toBe("unknown");
    expect(claudeSessionProcessState(dir, ID, probe([301]))).toBe("unknown");
    expect(claudeSessionProcessState(dir, ID, probe([302]))).toBe("unknown");
    // A dead one is nothing, and a live process that names another session is not ours.
    expect(claudeSessionProcessState(dir, ID, probe([]))).toBe("none");
    reg(303, { pid: 303, sessionId: "99999999-8888-4777-8666-555555555555" });
    expect(claudeSessionProcessState(dir, ID, probe([303]))).toBe("none");
  });

  test("a registration with no pid and no session is judged by the pid in its file name", () => {
    reg(400, {});
    expect(claudeSessionProcessState(dir, ID, probe([400]))).toBe("unknown");
    expect(claudeSessionProcessState(dir, ID, probe([]))).toBe("none");
  });

  test("a folder that cannot be listed is unknown, not none", () => {
    fs.mkdirSync(path.dirname(dir), { recursive: true });
    fs.writeFileSync(dir, "a file where the folder should be"); // ENOTDIR on readdir
    expect(claudeSessionProcessState(dir, ID, probe([]))).toBe("unknown");
    const unreadable = path.join(scratch, "unreadable");
    fs.mkdirSync(unreadable);
    fs.chmodSync(unreadable, 0o000);
    try {
      if (process.getuid?.() !== 0) expect(claudeSessionProcessState(unreadable, ID, probe([]))).toBe("unknown");
    } finally { fs.chmodSync(unreadable, 0o700); }
  });

  test("a registration that cannot be read or parsed is unknown while the pid in its name lives, and nothing once that pid is dead", () => {
    for (const broken of ["{ half", "", "null", "[]", "7"]) {
      reg(300, broken);
      expect(claudeSessionProcessState(dir, ID, probe([300]))).toBe("unknown");
      expect(claudeSessionProcessState(dir, ID, probe([]))).toBe("none");
    }
    // A registration that is a directory cannot be read either.
    fs.rmSync(path.join(dir, "300.json"));
    fs.mkdirSync(path.join(dir, "300.json"));
    expect(claudeSessionProcessState(dir, ID, probe([300]))).toBe("unknown");
    expect(claudeSessionProcessState(dir, ID, probe([]))).toBe("none");
  });

  test("one broken old file does not hide a live process of the session beside it", () => {
    reg(300, "{ half");
    reg(400);
    expect(claudeSessionProcessState(dir, ID, probe([400]))).toBe("alive");
    expect(claudeSessionProcessState(dir, ID, probe([300, 400]))).toBe("alive");
  });

  test("a start time that ps cannot read counts as the same process, a different start does not", () => {
    reg(500, { pid: 500, sessionId: ID, procStart: "Mon Dec 21 10:00:00 2026" });
    expect(claudeSessionProcessState(dir, ID, probe([500], null))).toBe("alive");
    expect(claudeSessionProcessState(dir, ID, probe([500], "Mon Dec 21 10:00:00 2026"))).toBe("alive");
    expect(claudeSessionProcessState(dir, ID, probe([500], "Tue Dec 22 08:00:00 2026"))).toBe("none");
  });

  test("a registration naming the session with no numeric pid is read by the pid in its file name", () => {
    reg(700, { sessionId: ID });
    reg(701, { pid: "701", sessionId: ID });
    expect(claudeSessionProcessState(dir, ID, probe([700]))).toBe("alive");
    expect(claudeSessionProcessState(dir, ID, probe([701]))).toBe("alive");
    expect(claudeSessionProcessState(dir, ID, probe([]))).toBe("none");
  });

  test("a start in clock ticks is asked for in clock ticks: the probe gets the registered form", () => {
    reg(800, { pid: 800, sessionId: ID, procStart: "118415987" });
    const asked: string[] = [];
    const ticks = (own: string): ProcessProbe => ({ alive: () => true, startOf: (_pid, registered) => { asked.push(registered); return own; } });
    expect(claudeSessionProcessState(dir, ID, ticks("118415987"))).toBe("alive");
    expect(claudeSessionProcessState(dir, ID, ticks("118415988"))).toBe("none");
    expect(asked).toEqual(["118415987", "118415987"]);
  });

  // The real probe: this test's own process, so it needs /proc.
  test.skipIf(process.platform !== "linux")("through the real probe on Linux, the right ticks are alive and ticks off by one are none", () => {
    const ticks = fs.readFileSync(`/proc/${process.pid}/stat`, "utf-8").split(") ").pop()!.split(" ")[19];
    reg(process.pid, { pid: process.pid, sessionId: ID, procStart: ticks });
    expect(claudeSessionProcessState(dir, ID)).toBe("alive");
    reg(process.pid, { pid: process.pid, sessionId: ID, procStart: String(Number(ticks) - 1) });
    expect(claudeSessionProcessState(dir, ID)).toBe("none");
    // The registration's namespace is read against this process's own.
    const own = fs.readlinkSync("/proc/self/ns/pid");
    reg(process.pid, { pid: process.pid, sessionId: ID, procStart: ticks, pidDomain: `linux:0123456789abcdef0123456789abcdef:${own}` });
    expect(claudeSessionProcessState(dir, ID)).toBe("alive");
    reg(process.pid, { pid: process.pid, sessionId: ID, procStart: ticks, pidDomain: "linux:0123456789abcdef0123456789abcdef:pid:[1]" });
    expect(claudeSessionProcessState(dir, ID)).toBe("unknown");
  });

  test("a registration from another pid namespace is unknown, whatever its pid says", () => {
    const ns = (own: string | null): ProcessProbe => ({ ...probe([900]), pidNamespace: () => own });
    reg(900, { pid: 900, sessionId: ID, pidDomain: "linux:0123456789abcdef0123456789abcdef:pid:[4026532999]" });
    expect(claudeSessionProcessState(dir, ID, ns("pid:[4026531836]"))).toBe("unknown");
    expect(claudeSessionProcessState(dir, ID, ns(null))).toBe("unknown");
    // Our own namespace: the pid means something. A domain with no namespace part (macOS) says nothing. Another session's registration is not ours.
    expect(claudeSessionProcessState(dir, ID, ns("pid:[4026532999]"))).toBe("alive");
    reg(900, { pid: 900, sessionId: ID, pidDomain: "darwin:abc" });
    expect(claudeSessionProcessState(dir, ID, ns(null))).toBe("alive");
    reg(900, { pid: 900, sessionId: "99999999-8888-4777-8666-555555555555", pidDomain: "linux:0123456789abcdef0123456789abcdef:pid:[4026532999]" });
    expect(claudeSessionProcessState(dir, ID, ns("pid:[4026531836]"))).toBe("none");
  });

  test("files that are not <pid>.json are not registrations", () => {
    reg(600);
    fs.renameSync(path.join(dir, "600.json"), path.join(dir, "notes.json"));
    expect(claudeSessionProcessState(dir, ID, probe([600]))).toBe("none");
  });
});

describe("what the other callers get is unchanged", () => {
  test("an unreadable folder and a broken registration are still skipped, as before", () => {
    fs.mkdirSync(path.dirname(dir), { recursive: true });
    fs.writeFileSync(dir, "x");
    expect(claudeSessionProcessAlive(dir, ID, probe([]))).toBe(false);
    fs.rmSync(dir);
    reg(300, "{ half");
    expect(claudeSessionProcessAlive(dir, ID, probe([300]))).toBe(false);
    reg(400);
    expect(claudeSessionProcessAlive(dir, ID, probe([400]))).toBe(true);
  });
});

describe("a Claude of another user", () => {
  // `alive` is a signal that EPERM turns into false; `exists` counts the process of another user as there.
  const foreign = (start: string | null = null): ProcessProbe => ({ alive: () => false, exists: (pid) => pid === 100, startOf: () => start });

  test("is alive to the cleanup, and its start time decides whether the pid is the registered one's", () => {
    reg(100, { pid: 100, sessionId: ID, procStart: "42" });
    expect(claudeSessionProcessState(dir, ID, foreign("42"))).toBe("alive");
    expect(claudeSessionProcessState(dir, ID, foreign(null))).toBe("alive");
    expect(claudeSessionProcessState(dir, ID, foreign("43"))).toBe("none");
  });

  test("the other callers, which hold work back, keep their answer", () => {
    reg(100, { pid: 100, sessionId: ID, procStart: "42" });
    expect(claudeSessionProcessAlive(dir, ID, foreign("42"))).toBe(false);
  });

  test("a registration with no session or one that cannot be read holds the session while such a process runs", () => {
    reg(100, { pid: 100 });
    expect(claudeSessionProcessState(dir, ID, foreign())).toBe("unknown");
    fs.rmSync(path.join(dir, "100.json"));
    reg(100, "{ not json");
    expect(claudeSessionProcessState(dir, ID, foreign())).toBe("unknown");
  });
});

// The real probe, not a stand-in: pid 1 belongs to root, so a signal from a normal user answers EPERM, which is a process of another user.
describe.skipIf(process.getuid?.() === 0)("the live probe", () => {
  test("a registration for a process of another user (EPERM) is alive to the cleanup, and not to the callers that hold work back", () => {
    reg(1, { pid: 1, sessionId: ID });
    expect(claudeSessionProcessState(dir, ID)).toBe("alive");
    expect(claudeSessionProcessAlive(dir, ID)).toBe(false);
  });
});
