import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { EventEmitter } from "node:events";
import * as fs from "fs";
import * as path from "path";
import { profileDir } from "./codexAccounts.js";
import { writeCodexSession } from "./jsonlGenerator.js";
import { CodexProfileLookupError, noteCodexProfileOfMessage } from "./codexProfileLaunch.js";
import { CodexProfileServers, selectCodexServer } from "./codexProfileServers.js";
import type { CodexAppServer } from "./codexAppServer.js";
import { ADOPT_MISS_LIMIT, adoptFromOtherHome, adoptMissingThread, copyThreadRollouts, stuckThreadMessage, ownHomeOf, resolveThreadProfile, settleThreadHome } from "./codexThreadHome.js";
import { loadedThreadProfile } from "./codexTurnRecovery.js";
import { strictStub } from "./test-helpers/strictStub.js";
import { codexMachine, type CodexMachine } from "./test-helpers/codexProfileHomes.js";

let machine: CodexMachine;
const THREAD = "0199aaaa-bbbb-cccc-dddd-eeeeffff0001";

beforeEach(() => {
  machine = codexMachine();
  machine.saveProfile("work", "work@example.test", "acct-work");
});
afterEach(() => machine.restore());

/** A server that cannot be reached: a thread this machine has a record of needs no answer from it. */
const offline = { getProjectInfo: async () => { throw new Error("offline"); } };

function writeRollout(home: string, threadId = THREAD, text = "line 1\n", day = "2026/12/18"): string {
  const file = path.join(home, "sessions", day, `rollout-2026-12-18T10-00-00-${threadId}.jsonl`);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, text);
  return file;
}

/** Whether the home holds the thread's rollout with exactly this text. */
const rolloutIn = (home: string, text: string): boolean => {
  const file = path.join(home, "sessions", "2026", "12", "18", `rollout-2026-12-18T10-00-00-${THREAD}.jsonl`);
  return fs.existsSync(file) && fs.readFileSync(file, "utf8") === text;
};

describe("a profile that is the machine's signed-in account when its thread is resumed", () => {
  test("a thread started in the machine's home follows the profile to its own home after a login switch", async () => {
    // work is signed in: its sessions go to the machine's home.
    writeRollout(machine.home, THREAD, "a\nb\n");
    machine.signIn("other@example.test", "acct-other");
    const record = { threadId: THREAD, profile: { id: "work", home: "machine" as const } };
    const resolved = await resolveThreadProfile(offline, "c1", record);
    expect(resolved).toMatchObject({ id: "work", home: profileDir("work"), homeKind: "profile" });
    expect(rolloutIn(profileDir("work"), "a\nb\n")).toBe(true);
    // The source is left alone: it is a copy, never a move.
    expect(rolloutIn(machine.home, "a\nb\n")).toBe(true);
  });

  test("a thread started in the profile's own home follows it to the machine's home when the account signs in", async () => {
    machine.signIn("other@example.test", "acct-other");
    writeRollout(profileDir("work"), THREAD, "p1\np2\n");
    machine.signIn("work@example.test", "acct-work");
    const record = { threadId: THREAD, profile: { id: "work", home: "profile" as const } };
    const resolved = await resolveThreadProfile(offline, "c1", record);
    expect(resolved).toMatchObject({ id: "work", home: machine.home, homeKind: "machine" });
    expect(rolloutIn(machine.home, "p1\np2\n")).toBe(true);
  });

  test("a thread whose home still holds its account is not copied anywhere", async () => {
    machine.signIn("other@example.test", "acct-other");
    writeRollout(profileDir("work"));
    const resolved = await resolveThreadProfile(offline, "c1", { threadId: THREAD, profile: { id: "work", home: "profile" } });
    expect(resolved?.homeKind).toBe("profile");
    expect(fs.existsSync(path.join(machine.home, "sessions"))).toBe(false);
  });

  test("a thread with no profile on record is not trusted as unprofiled: the row decides, and an unreadable one retries", async () => {
    expect(await resolveThreadProfile({ getProjectInfo: async () => ({ codex_profile: null }) }, "c1", { threadId: THREAD })).toBeNull();
    expect((await resolveThreadProfile({ getProjectInfo: async () => ({ codex_profile: "work" }) }, "c2", { threadId: THREAD }))?.id).toBe("work");
    // No record at all is unknown, so an unreadable row retries. A record that holds no profile (one from before profiles) is none.
    await expect(resolveThreadProfile(offline, "c3", undefined)).rejects.toBeInstanceOf(CodexProfileLookupError);
    expect(await resolveThreadProfile(offline, "c4", { threadId: THREAD })).toBeNull();
  });

  test("a record whose profile this daemon cannot read is unknown, not none: an unreadable row retries instead of the machine's login", async () => {
    const record = { threadId: THREAD, ...loadedThreadProfile({ profile: { id: "work", home: "somewhere-newer" } }) };
    await expect(resolveThreadProfile(offline, "c5", record)).rejects.toBeInstanceOf(CodexProfileLookupError);
    // The row still decides when it can be read.
    expect((await resolveThreadProfile({ getProjectInfo: async () => ({ codex_profile: "work" }) }, "c6", record))?.id).toBe("work");
  });

  describe("selection with the profile a pending message carried", () => {
    /** The daemon's selection: resolve is resolveThreadProfile over a server that counts its reads and fails them. */
    function selecting() {
      const reads = { count: 0 };
      const server = { getProjectInfo: async () => { reads.count++; throw new Error("offline"); } };
      const main = strictStub<CodexAppServer>("machine server", { running: true });
      const made: string[] = [];
      const pool = new CodexProfileServers(({ home }) => {
        made.push(home);
        // The events are real; every other call the selection could make on a server throws.
        return strictStub<CodexAppServer>("profile server", Object.assign(new EventEmitter(), { running: true, binaryMissing: false, start() {}, stop() {}, drainTurns: async () => {} }) as unknown as Partial<CodexAppServer>);
      });
      const select = (id: string) => selectCodexServer({ pool, main: () => main, live: () => false, resolve: (c) => resolveThreadProfile(server, c, undefined) }, id);
      return { reads, main, made, pool, select };
    }

    test("a session with no profile selects the machine's server without reading the row", async () => {
      const t = selecting();
      noteCodexProfileOfMessage("sel-1", { conversation_codex_profile: null });
      expect(await t.select("sel-1")).toBe(t.main);
      expect(t.reads.count).toBe(0);
      expect(t.made).toEqual([]);
    });

    test("a session under a profile selects that profile's own server, without a read", async () => {
      machine.signIn("other@example.test", "acct-other"); // another account is signed in, so work runs in its own home
      const t = selecting();
      noteCodexProfileOfMessage("sel-2", { conversation_codex_profile: "work" });
      const server = await t.select("sel-2");
      expect(server).not.toBe(t.main);
      expect(t.made).toEqual([profileDir("work")]);
      expect(t.pool.pinOf("sel-2")).toEqual({ id: "work", home: "profile" });
      expect(t.reads.count).toBe(0);
    });

    test("with nothing carried and an unreadable row, a conversation is never put on the machine's server", async () => {
      const t = selecting();
      await expect(t.select("sel-3")).rejects.toBeInstanceOf(CodexProfileLookupError);
      expect(t.reads.count).toBe(1);
    });
  });

  test("copies of one thread at once all complete, leave the whole rollout and no temp file behind", async () => {
    const big = "x".repeat(79) + "\n";
    const text = big.repeat(60_000); // ~4.8 MB, enough for the two copies to overlap
    const source = writeRollout(machine.home, THREAD, text);
    const logged: string[] = [];
    const copies = await Promise.all([1, 2, 3].map(() => copyThreadRollouts(machine.home, profileDir("work"), THREAD, (line) => logged.push(line))));
    // One that looks after another has finished finds the whole rollout there and copies nothing.
    expect(copies).toContain(1);
    expect(copies.filter((n) => n !== 0 && n !== 1)).toEqual([]);
    expect(logged).toEqual([]);
    const dir = path.dirname(path.join(profileDir("work"), path.relative(machine.home, source)));
    expect(fs.readdirSync(dir)).toEqual([path.basename(source)]);
    expect(rolloutIn(profileDir("work"), text)).toBe(true);
  });

  test("a copy still under way never replaces what the thread wrote after another copy finished", async () => {
    const text = ("x".repeat(79) + "\n").repeat(60_000);
    const source = writeRollout(machine.home, THREAD, text);
    const target = path.join(profileDir("work"), path.relative(machine.home, source));
    const copies = [1, 2, 3].map(() => copyThreadRollouts(machine.home, profileDir("work"), THREAD));
    await Promise.race(copies);
    // Codex resumes the thread in its new home as soon as one copy is in.
    fs.appendFileSync(target, "new turn\n");
    await Promise.all(copies);
    expect(fs.readFileSync(target, "utf8") === `${text}new turn\n`).toBe(true);
  });

  test("an older copy in the target never replaces a longer one, and a longer one replaces an older copy", async () => {
    const stale = writeRollout(machine.home, THREAD, "a\n");
    writeRollout(profileDir("work"), THREAD, "a\nb\nc\n");
    expect(await copyThreadRollouts(profileDir("work"), machine.home, THREAD)).toBe(1);
    expect(fs.readFileSync(stale, "utf8")).toBe("a\nb\nc\n");
    expect(await copyThreadRollouts(profileDir("work"), machine.home, THREAD)).toBe(0);
    writeRollout(profileDir("work"), THREAD, "short\n");
    expect(await copyThreadRollouts(profileDir("work"), machine.home, THREAD)).toBe(0);
    expect(fs.readFileSync(stale, "utf8")).toBe("a\nb\nc\n");
  });

  test("a copy that fails is logged with the thread and the error code, and never a path", async () => {
    writeRollout(machine.home, THREAD, "mine\n");
    // A file where the target's sessions dir should be: the copy cannot be made.
    fs.mkdirSync(profileDir("work"), { recursive: true });
    fs.writeFileSync(path.join(profileDir("work"), "sessions"), "not a dir");
    const lines: string[] = [];
    expect(await copyThreadRollouts(machine.home, profileDir("work"), THREAD, (line) => lines.push(line))).toBe(0);
    expect(lines).toHaveLength(1);
    expect(lines[0]).toContain(THREAD.slice(0, 8));
    expect(lines[0]).toMatch(/: [A-Z]+$/);
    expect(lines[0]).not.toContain(machine.root);
    expect(lines[0]).not.toContain(THREAD);
  });

  test("a part file a crash left behind is cleaned before the copy, and one being written now is left alone", async () => {
    writeRollout(machine.home, THREAD, "mine\n");
    const dir = path.join(profileDir("work"), "sessions", "2026", "12", "18");
    fs.mkdirSync(dir, { recursive: true });
    const name = `rollout-2026-12-18T10-00-00-${THREAD}.jsonl`;
    const stale = path.join(dir, `${name}.99999.part`);
    const fresh = path.join(dir, `${name}.88888.part`);
    fs.writeFileSync(stale, "half");
    fs.writeFileSync(fresh, "half");
    const old = new Date(Date.now() - 10 * 60_000);
    fs.utimesSync(stale, old, old);
    expect(await copyThreadRollouts(machine.home, profileDir("work"), THREAD)).toBe(1);
    expect(fs.existsSync(stale)).toBe(false);
    expect(fs.existsSync(fresh)).toBe(true);
    expect(rolloutIn(profileDir("work"), "mine\n")).toBe(true);
  });

  test("only the thread's own rollout is copied", async () => {
    writeRollout(machine.home, THREAD, "mine\n");
    writeRollout(machine.home, "0199aaaa-bbbb-cccc-dddd-eeeeffff0002", "someone else's\n");
    expect(await copyThreadRollouts(machine.home, profileDir("work"), THREAD)).toBe(1);
    expect(fs.readdirSync(path.join(profileDir("work"), "sessions", "2026", "12", "18"))).toEqual([`rollout-2026-12-18T10-00-00-${THREAD}.jsonl`]);
    expect(await copyThreadRollouts(machine.home, profileDir("work"), "../../etc/x")).toBe(0);
  });

  test("a pin of another profile, or none, moves nothing", async () => {
    writeRollout(machine.home);
    expect(await settleThreadHome(undefined, { id: "work", home: "profile" }, THREAD)).toBe(false);
    expect(await settleThreadHome({ id: "home", home: "machine" }, { id: "work", home: "profile" }, THREAD)).toBe(false);
  });
});

describe("a thread the server calls missing", () => {
  test("is found in the account's other home and copied across, so its record can stay", async () => {
    machine.signIn("other@example.test", "acct-other");
    writeRollout(machine.home, THREAD, "x\n");
    // Resumed in the profile's home (where it is not), the other home is the machine's.
    expect(await adoptFromOtherHome({ id: "work", home: "profile" }, THREAD)).toBe("copied");
    expect(rolloutIn(profileDir("work"), "x\n")).toBe(true);
  });

  test("is found when its copy is already in the home it was resumed in", async () => {
    machine.signIn("other@example.test", "acct-other");
    writeRollout(machine.home, THREAD, "x\n");
    writeRollout(profileDir("work"), THREAD, "x\n");
    expect(await copyThreadRollouts(machine.home, profileDir("work"), THREAD)).toBe(0);
    expect(await adoptFromOtherHome({ id: "work", home: "profile" }, THREAD)).toBe("present");
    // Nothing in the other home at all: the copy that is there is the thread.
    fs.rmSync(path.join(machine.home, "sessions"), { recursive: true });
    expect(await adoptFromOtherHome({ id: "work", home: "profile" }, THREAD)).toBe("present");
  });

  test("is gone for good when neither home has it", async () => {
    expect(await adoptFromOtherHome({ id: "work", home: "profile" }, THREAD)).toBe("none");
    expect(await adoptFromOtherHome({ id: "work", home: "machine" }, THREAD)).toBe("none");
  });
});

describe("a thread the server keeps calling missing while its rollout is in its home", () => {
  const pin = { id: "work", home: "profile" as const };

  test("is retried a few times and then let go once, with a clear error for the session", async () => {
    machine.signIn("other@example.test", "acct-other");
    writeRollout(profileDir("work"), THREAD, "x\n");
    const record: { threadId: string; adoptMisses?: number } = { threadId: THREAD };
    const said: string[] = [];
    const verdicts = [];
    for (let pass = 0; pass < ADOPT_MISS_LIMIT; pass++) verdicts.push(await adoptMissingThread(pin, record, undefined, (error) => said.push(error)));
    expect(verdicts.map((v) => v.keep)).toEqual([true, true, false]);
    expect(verdicts.map((v) => v.error)).toEqual([undefined, undefined, stuckThreadMessage]);
    expect(said).toEqual([stuckThreadMessage]);
  });

  test("a rollout that was just copied is not a miss, and a thread in neither home is let go at once without an error", async () => {
    machine.signIn("other@example.test", "acct-other");
    const record: { threadId: string; adoptMisses?: number } = { threadId: THREAD };
    expect(await adoptMissingThread(pin, record)).toEqual({ keep: false });
    writeRollout(machine.home, THREAD, "x\n");
    expect(await adoptMissingThread(pin, record)).toEqual({ keep: true });
    expect(record.adoptMisses).toBeUndefined();
  });
});

describe("a fork's imported history", () => {
  test("goes to the profile's own home for a profile thread, and to the machine's default home otherwise", () => {
    expect(ownHomeOf({ id: "work", home: "profile" })).toBe(profileDir("work"));
    expect(ownHomeOf({ id: "work", home: "machine" })).toBeUndefined();
    expect(ownHomeOf(undefined)).toBeUndefined();
    const { filePath } = writeCodexSession("{}\n", "fork-id", "codecast-fork", ownHomeOf({ id: "work", home: "profile" }));
    expect(filePath.startsWith(path.join(profileDir("work"), "sessions"))).toBe(true);
    expect(fs.existsSync(filePath)).toBe(true);
  });
});
