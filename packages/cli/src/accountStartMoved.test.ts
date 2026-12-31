// A start the server moved to another machine carries `owner_only`: only the machine that owns the session runs it, and a
// copy left behind runs nowhere else.
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { execFileSync } from "node:child_process";
import { mkdirSync } from "node:fs";
import * as path from "node:path";
import { refusedStart } from "./accountStartHold.js";
import { writeAccountToken } from "./ccAccounts.js";
import { codecastPath } from "./codecastDir.js";
import { BlankStartHoldError } from "./terminalHold.js";
import { isolateCodecastDir, type IsolatedCodecastDir } from "./test-helpers/codecastDir.js";
import { ACCOUNT_START_SESSION as SESSION, accountStartDaemon, type AccountStartOpts } from "./test-helpers/accountStartDaemon.js";

const TOKEN = `sk-ant-oat01-${"a".repeat(95)}`;
const signIn = (name: string) => writeAccountToken(name, TOKEN);

let dir: IsolatedCodecastDir;
let repo: string;
// A refusal this process recorded is held in memory for its life, so each test's conversation is its own.
let n = 0;
let conv: string;
beforeEach(() => {
  dir = isolateCodecastDir();
  conv = `moved${process.pid}x${++n}`;
  repo = path.join(codecastPath("."), "project");
  mkdirSync(repo, { recursive: true });
  execFileSync("git", ["init", "-q", repo]);
});
afterEach(() => dir.restore());

const spawnArgs = (account: string, more: object = {}) => ({
  conversation_id: conv, session_id: SESSION, agent_type: "claude_code", project_path: repo,
  cc_account: account, cc_account_required: true, ...more,
});

const daemon = (opts?: AccountStartOpts) => accountStartDaemon({ conv, repo }, opts);

const held = async (run: Promise<unknown>) => {
  const err = await run.then(() => null, (e) => e);
  expect(err).toBeInstanceOf(BlankStartHoldError);
  return err as BlankStartHoldError;
};

describe("a start the server moved", () => {
  test("does nothing on a machine that does not own the session", async () => {
    signIn("late");
    const d = await daemon({ elsewhere: true });
    await d.start("cmd-1", spawnArgs("late", { owner_only: true }));
    expect(d.panes).toEqual([]);
    expect(d.reports).toEqual([]);
  });

  test("waits when the owner cannot be asked, and runs on the next send", async () => {
    signIn("late");
    const opts = { offline: true };
    const d = await daemon(opts);
    const args = spawnArgs("late", { owner_only: true });
    await d.start("cmd-1", args);
    expect(d.panes).toEqual([]);
    opts.offline = false;
    await d.start("cmd-1", args);
    expect(d.panes).toHaveLength(1);
  });

  test("leaves the copy on the machine it left unrun", async () => {
    const opts = { elsewhere: false };
    const d = await daemon(opts);
    await d.start("cmd-1", spawnArgs("late"));
    signIn("late");
    opts.elsewhere = true;
    await held(d.deliver());
    expect(d.panes).toEqual([]);
    expect(refusedStart(conv)?.id).toBe("cmd-1");
  });

  test("stops a copy that is running when the session moves away, and keeps it", async () => {
    let go!: () => void;
    const wait = new Promise<void>((resolve) => { go = resolve; });
    const d = await daemon({ worktree: () => wait.then(() => null) as unknown as Promise<object> });
    await d.start("cmd-1", spawnArgs("late", { isolated: true }));
    signIn("late");
    const delivery = d.deliver().catch(() => {});
    await Bun.sleep(50);
    const released = d.release("cmd-2");
    await Bun.sleep(50);
    go();
    await Promise.all([delivery, released]);
    expect(d.panes).toEqual([]);
    expect(refusedStart(conv)?.id).toBe("cmd-1");
  });
});

describe("the release that drops a saved start, however late it comes", () => {
  test("takes only the start it names and touches no session, twice over", async () => {
    const d = await daemon();
    await d.start("cmd-1", spawnArgs("late"));
    await d.drop("cmd-2", ["cmd-1"]);
    await d.drop("cmd-2b", ["cmd-1"]);
    expect(refusedStart(conv)).toBeNull();
    expect(d.cleared).toEqual([]);
    expect(d.kills).toEqual([]);
    expect(d.reports.slice(1).map((r) => r.error)).toEqual([undefined, undefined]);
  });

  test("stops a replay of that start which has opened nothing yet", async () => {
    const { promise: wait, resolve: go } = Promise.withResolvers<void>();
    const d = await daemon({ worktree: () => wait.then(() => null) as unknown as Promise<object> });
    await d.start("cmd-1", spawnArgs("late", { isolated: true }));
    signIn("late");
    const delivery = d.deliver().catch(() => {});
    await Bun.sleep(50);
    await d.drop("cmd-2", ["cmd-1"]);
    go();
    await delivery;
    expect(d.panes).toEqual([]);
    expect(refusedStart(conv)).toBeNull();
  });

  test("leaves a newer saved start", async () => {
    const d = await daemon();
    await d.start("cmd-3", spawnArgs("late"));
    await d.drop("cmd-4", ["cmd-1"]);
    expect(refusedStart(conv)?.id).toBe("cmd-3");
    expect(d.cleared).toEqual([]);
  });
});

describe("a session moved back to the machine that holds a copy", () => {
  test("never runs it once the drop release says it ran elsewhere", async () => {
    const d = await daemon();
    await d.start("cmd-1", spawnArgs("late"));
    signIn("late");
    await d.drop("cmd-2", ["cmd-1"]);
    await d.deliver();
    expect(d.typed.join()).not.toContain("go");
    expect(refusedStart(conv)).toBeNull();
  });

  test("runs the start once when it had run nowhere", async () => {
    const d = await daemon();
    await d.start("cmd-1", spawnArgs("late"));
    signIn("late");
    await d.start("cmd-3", spawnArgs("late", { owner_only: true }));
    expect(d.panes).toHaveLength(1);
    expect(refusedStart(conv)).toBeNull();
  });
});
