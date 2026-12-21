import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { ServerLedger, serverOfEnvironment } from "./ledger.js";

let dir: string;
let file: string;
beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), "ledger-"));
  file = path.join(dir, "session-servers.jsonl");
});
afterEach(() => fs.rmSync(dir, { recursive: true, force: true }));

const SESSION = "11111111-2222-3333-4444-555555555555";

describe("ServerLedger", () => {
  test("a session is pinned to the first server it was given and keeps it", () => {
    const l = new ServerLedger(file);
    expect(l.pin(SESSION, "conv1", "work")).toBe("work");
    expect(l.pin(SESSION, "conv1", "default")).toBe("work");
    expect(l.serverOfSession(SESSION)).toBe("work");
    expect(l.serverOfConversation("conv1")).toBe("work");
  });

  test("a conversation first seen later is bound to its session's server, not the one asked for", () => {
    const l = new ServerLedger(file);
    l.pin(SESSION, undefined, "work");
    expect(l.pin(SESSION, "conv2", "default")).toBe("work");
    expect(l.serverOfConversation("conv2")).toBe("work");
  });

  test("the pin survives a restart, and a line appended later cannot move a session", () => {
    new ServerLedger(file).pin(SESSION, "conv1", "work");
    fs.appendFileSync(file, JSON.stringify({ session: SESSION, conversation: "conv1", server: "default" }) + "\n");
    const l = new ServerLedger(file);
    expect(l.serverOfSession(SESSION)).toBe("work");
    expect(l.serverOfConversation("conv1")).toBe("work");
  });

  test("a torn last line is skipped and the rest still reads", () => {
    new ServerLedger(file).pin(SESSION, "conv1", "work");
    fs.appendFileSync(file, '{"session":"x","serv');
    expect(new ServerLedger(file).serverOfSession(SESSION)).toBe("work");
  });

  test("a line that is not an entry in the middle of the file, or a file that cannot be read, leaves the pins unknown", () => {
    new ServerLedger(file).pin(SESSION, "conv1", "work");
    expect(new ServerLedger(file).unreadable).toBeUndefined();
    fs.appendFileSync(file, "garbage in the middle\n");
    fs.appendFileSync(file, JSON.stringify({ session: "later", server: "default" }) + "\n");
    const torn = new ServerLedger(file);
    expect(torn.unreadable).toContain("line 3");
    expect(torn.unreadable).toContain("not an entry");
    // What did parse still reads.
    expect(torn.serverOfSession(SESSION)).toBe("work");
    // A directory where the file should be cannot be read at all.
    const asDir = path.join(dir, "as-dir.jsonl");
    fs.mkdirSync(asDir);
    expect(new ServerLedger(asDir).unreadable).toContain("cannot be read");
    // No file is an empty ledger, and a torn last line is a write cut short.
    expect(new ServerLedger(path.join(dir, "absent.jsonl")).unreadable).toBeUndefined();
  });

  test("a session id inside a transcript path names its server", () => {
    const l = new ServerLedger(file);
    l.pin(SESSION, undefined, "work");
    expect(l.serverOfPath(`/home/me/.claude/projects/-work-app/${SESSION}.jsonl`)).toBe("work");
    expect(l.serverOf(`/home/me/.claude/projects/-work-app/${SESSION}.jsonl`)).toBeUndefined();
    expect(l.serverOf("/home/me/.claude/projects/-work-app/other.jsonl")).toBeUndefined();
  });

  test("ids a server's feed handed out are remembered for this process only", () => {
    const l = new ServerLedger(file);
    l.remember("msg1", "lab");
    expect(l.serverOfFeed("msg1")).toBe("lab");
    // A feed record is not a pin: it never says where a conversation's own calls go.
    expect(l.serverOf("msg1")).toBeUndefined();
    l.remember("conv9", "lab");
    expect(l.serverOf("conv9")).toBeUndefined();
    expect(new ServerLedger(file).serverOfFeed("msg1")).toBeUndefined();
  });

  test("pinAll writes one line per new entry and leaves earlier pins alone", () => {
    const l = new ServerLedger(file);
    l.pin("s1", "c1", "work");
    l.pinAll([["s1", "c1"], ["s2", "c2"]], "default");
    expect(l.serverOfSession("s1")).toBe("work");
    expect(l.serverOfSession("s2")).toBe("default");
    expect(l.serverOfConversation("c2")).toBe("default");
    expect(fs.readFileSync(file, "utf-8").trim().split("\n")).toHaveLength(4);
  });

  test("pinAll gives a session to its conversation's server, not the one asked for: a fork cached before it was pinned, then a restart", () => {
    const l = new ServerLedger(file);
    l.pin("s1", "c-work", "work");
    l.pinAll([["s1", "c-work"], ["s2-fork", "c-work"]], "default");
    expect(l.serverOfSession("s2-fork")).toBe("work");
    expect(new ServerLedger(file).serverOfSession("s2-fork")).toBe("work");
    // A conversation seen only through its session follows the session.
    l.pin("s3", undefined, "lab");
    l.pinAll([["s3", "c3"]], "default");
    expect(l.serverOfConversation("c3")).toBe("lab");
  });

  test("hasExtraPins is true only when something is pinned to a server other than the default", () => {
    const l = new ServerLedger(file);
    expect(l.hasExtraPins()).toBe(false);
    l.pin("s1", "c1", "default");
    expect(l.hasExtraPins()).toBe(false);
    l.pin("s2", undefined, "work");
    expect(l.hasExtraPins()).toBe(true);
  });

  test("a process inside a session finds the session's server from the variables the hooks export", () => {
    new ServerLedger(file).pin("sess-1", "conv-1", "work");
    expect(serverOfEnvironment({ CODECAST_CONVERSATION_ID: "conv-1" }, file)).toBe("work");
    expect(serverOfEnvironment({ CODECAST_SESSION_ID: "sess-1" }, file)).toBe("work");
    expect(serverOfEnvironment({ CODECAST_MANAGED_SESSION: "sess-1" }, file)).toBe("work");
    expect(serverOfEnvironment({ CODECAST_CONVERSATION_ID: "conv-other" }, file)).toBeUndefined();
    expect(serverOfEnvironment({}, file)).toBeUndefined();
    expect(serverOfEnvironment({ CODECAST_CONVERSATION_ID: "conv-1" }, path.join(dir, "missing.jsonl"))).toBeUndefined();
  });

  test("the file is private to the person", () => {
    new ServerLedger(file).pin("s1", "c1", "work");
    expect(fs.statSync(file).mode & 0o077).toBe(0);
  });
});
