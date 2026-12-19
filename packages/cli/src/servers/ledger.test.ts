import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { ServerLedger } from "./ledger.js";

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

  test("a session id inside a transcript path names its server", () => {
    const l = new ServerLedger(file);
    l.pin(SESSION, undefined, "work");
    expect(l.serverOf(`/home/me/.claude/projects/-work-app/${SESSION}.jsonl`)).toBe("work");
    expect(l.serverOf("/home/me/.claude/projects/-work-app/other.jsonl")).toBeUndefined();
  });

  test("ids a server's feed handed out are remembered for this process only", () => {
    const l = new ServerLedger(file);
    l.remember("msg1", "lab");
    expect(l.serverOf("msg1")).toBe("lab");
    expect(new ServerLedger(file).serverOf("msg1")).toBeUndefined();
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

  test("the file is private to the person", () => {
    new ServerLedger(file).pin("s1", "c1", "work");
    expect(fs.statSync(file).mode & 0o077).toBe(0);
  });
});
