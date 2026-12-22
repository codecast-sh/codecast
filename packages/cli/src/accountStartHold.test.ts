// A spawn on an account with no saved login was refused by start_session, and seconds later the delivery of its first
// message started it anyway, on the machine's default login. The delivery start itself is run here, cut from the
// daemon's source with its lookups stubbed: the daemon needs a boot to reach it.
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import * as holds from "./accountStartHold.js";
import { startAccountProblem, writeAccountToken } from "./ccAccounts.js";
import { codecastPath } from "./codecastDir.js";
import { BlankStartHoldError } from "./terminalHold.js";
import { isolateCodecastDir, type IsolatedCodecastDir } from "./test-helpers/codecastDir.js";
import { functionBlock } from "./test-helpers/sourceRegion.js";

const daemon = readFileSync(new URL("./daemon.ts", import.meta.url), "utf8");
const deliveryStart = new Bun.Transpiler({ loader: "ts" }).transformSync(functionBlock(daemon, "startFreshSessionForDelivery").text)
  .replaceAll('await import("./accountStartHold.js")', "holds");
const { accountStartHold, recordAccountStart } = holds;

let dir: IsolatedCodecastDir;
// A refusal this process recorded is held in memory for its life, so each test's conversation is its own.
let n = 0;
let conv: string;
beforeEach(() => { dir = isolateCodecastDir(); conv = `conv-${process.pid}-${++n}`; });
afterEach(() => dir.restore());

function delivery(opts: { live?: object } = {}) {
  const launched: string[] = [];
  const errors: string[] = [];
  const entry = { tmuxSession: "cc-claude-new" };
  const deps = {
    holds, BlankStartHoldError,
    PendingDeliveryHeldError: class extends Error {},
    freshDeliveryStartVerdict: async () => ({ kind: "start" }),
    blankStartRefusal: () => null,
    findLiveTmuxForConversation: async () => opts.live ?? null,
    startedSessionTmux: new Map(), pendingSessionStarts: new Map(),
    readConfig: () => ({ convex_url: "https://x.convex.cloud", auth_token: "t" }),
    fetchExport: async () => ({ conversation: { agent_type: "claude_code" }, messages: [] }),
    fromConvexAgentType: () => "claude",
    regenerationCwd: async () => "/project",
    recoverBlankCodexForDelivery: async () => false,
    hasTmux: () => true,
    placeFreshDeliverySession: () => ({ kind: "ok", cwd: "/project" }),
    isRemoteDevice: () => false,
    launchBlankAgentPane: async (o: { conversationId: string }) => { launched.push(o.conversationId); return { entry, started: true }; },
    ensureManagedSessionHeartbeat: () => {},
    syncServiceRef: {
      setSessionError: async (_: string, error: string) => { errors.push(error); },
      registerManagedSession: async () => {},
    },
    logDelivery: () => {}, logConvexFailure: () => {},
  };
  const run = new Function(...Object.keys(deps), `${deliveryStart}\nreturn startFreshSessionForDelivery;`)(...Object.values(deps)) as (id: string) => Promise<unknown>;
  return { run, launched, errors, entry };
}

describe("the first message of a spawn refused for its account", () => {
  test("is held with the reason, and starts nothing on the default login", async () => {
    expect(startAccountProblem({ cc_account: "nope", cc_account_required: true })).not.toBeNull();
    recordAccountStart(conv, "nope");
    const d = delivery();
    const outcome = (await d.run(conv).catch((err) => err)) as BlankStartHoldError;
    expect(d.launched).toEqual([]);
    expect(outcome).toBeInstanceOf(BlankStartHoldError);
    expect(outcome.holdReason).toContain('no saved account named "nope"');
    expect(d.errors).toHaveLength(1);
    expect(d.errors[0]).toStartWith('Not started: no saved account named "nope"');
  });

  test("starts the session once the account can be used", async () => {
    recordAccountStart(conv, "late");
    expect(accountStartHold(conv)).toContain('no saved account named "late"');
    writeAccountToken("late", `sk-ant-oat01-${"a".repeat(95)}`);
    const d = delivery();
    expect(await d.run(conv)).toBe(d.entry);
    expect(d.launched).toEqual([conv]);
  });

  test("goes to a live session the conversation already has", async () => {
    recordAccountStart(conv, "nope");
    const live = { tmuxSession: "cc-claude-live" };
    const d = delivery({ live });
    expect(await d.run(conv)).toBe(live);
    expect(d.launched).toEqual([]);
  });

  test("a conversation no start was refused for still starts", async () => {
    const d = delivery();
    expect(await d.run(conv)).toBe(d.entry);
    expect(d.errors).toEqual([]);
  });
});

describe("the refusal", () => {
  test("outlives the daemon that made it, until a start goes ahead", () => {
    const file = codecastPath("refused-account-starts.json");
    recordAccountStart(conv, "nope");
    expect(JSON.parse(readFileSync(file, "utf8"))[conv].account).toBe("nope");
    recordAccountStart(conv, null);
    expect(accountStartHold(conv)).toBeNull();
    expect(JSON.parse(readFileSync(file, "utf8"))).toEqual({});
  });

  test("is recorded by start_session, and forgotten when a start goes ahead or a blank pane comes up", () => {
    const at = daemon.indexOf("const accountProblem = startAccountProblem(parsed);");
    expect(daemon.slice(at, daemon.indexOf("if (accountProblem) {", at))).toContain("recordAccountStart(conversationId, accountProblem ? String(parsed.cc_account) : null)");
    const launch = functionBlock(daemon, "launchBlankAgentPane").text;
    expect(launch.indexOf("recordAccountStart(conversationId, null)")).toBeGreaterThan(launch.indexOf('"new-session"'));
  });
});
