// A spawn on an account with no saved login was refused by start_session, and seconds later the delivery of its first
// message started it anyway, on the machine's default login. The daemon needs a boot to reach these paths, so its own
// functions run here cut from its source: the refusal, the delivery start, and the command batch that runs the saved
// start again, down to the command typed into the pane. Only the lookups, the server and tmux are stand-ins.
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, statSync } from "node:fs";
import * as path from "node:path";
import { accountSourcePrefix, startAccountProblem, writeAccountToken } from "./ccAccounts.js";
import { codecastPath } from "./codecastDir.js";
import { isolatedStartOf, isolatedWorktree, recordIsolatedStart } from "./isolatedStart.js";
import { BLANK_START_HOLD_RECHECK_MS, BlankStartHoldError } from "./terminalHold.js";
import { isolateCodecastDir, type IsolatedCodecastDir } from "./test-helpers/codecastDir.js";
import { cutDaemon } from "./test-helpers/cutDaemon.js";

const TOKEN = `sk-ant-oat01-${"a".repeat(95)}`;
const SESSION = "11111111-2222-4333-8444-555555555555";
const signIn = (name: string) => writeAccountToken(name, TOKEN);

let dir: IsolatedCodecastDir;
let repo: string;
// A refusal this process recorded is held in memory for its life, so each test's conversation is its own.
let n = 0;
let conv: string;
beforeEach(() => {
  dir = isolateCodecastDir();
  conv = `conv${process.pid}x${++n}`;
  repo = path.join(codecastPath("."), "project");
  mkdirSync(repo, { recursive: true });
  execFileSync("git", ["init", "-q", repo]);
});
afterEach(() => dir.restore());

const spawnArgs = (account: string, more: object = {}) => ({
  conversation_id: conv, session_id: SESSION, agent_type: "claude_code", project_path: repo,
  cc_account: account, cc_account_required: true, ...more,
});

async function daemon(opts: { live?: object; worktree?: () => object } = {}) {
  const typed: string[] = [];
  const panes: string[] = [];
  const errors: string[] = [];
  const reports: Array<{ id: string; error?: string }> = [];
  const claims: string[] = [];
  const cut = await cutDaemon([
    "startFreshSessionForDelivery", "launchBlankAgentPane", "blankLaunchAccount", "executeCommandBatch", "executeRemoteCommand",
    "forgetProcessedCommand", "primeCommandClaims", "takePrimedClaim", "agentSwitchConversationId", "sessionStartConversationId",
    "refusedStartRun", "SAFE_ARG_RE", "buildBlankLaunchArgs", "sanitizeBinaryArgs", "validatePath", "getInitialManagedSessionId",
  ], {
    processedCommandIds: new Set(), processedPollCommandIds: new Set(), DETACHED_COMMANDS: new Set(), OUTCOME_LOGGED_COMMANDS: new Set(),
    primedClaims: new Map(), pendingAgentSwitches: new Map(), pendingSessionStarts: new Map(), startedSessionTmux: new Map(),
    CONFIG_DIR: codecastPath("."), TMUX_SIZE_ARGS: [], activeConfig: null, claudeSdkBackend: null,
    log: () => {}, logDelivery: () => {}, logConvexFailure: () => {}, commandLogContext: () => "", dropClaim: () => {}, holdClaim: () => {},
    cloudAgents: { start: async () => null }, refuseMissingAgent: async () => undefined, stableLaunchOptions: () => null,
    launchScopeRefusal: () => null, claudeProfileLaunchFor: async () => null, hasTmux: () => true, isRemoteDevice: () => false,
    teardownConversationBackendsLive: async () => ({}), replyStreamFragment: async () => "", waitingLaunchPrompt: async () => null,
    markLaunched: () => {}, disclaimPrefix: () => "", chooseClaudeBackend: () => "tmux", ensureStableHookForLaunch: () => {},
    setTmuxSessionOption: async () => {}, stampCodexPaneAccount: async () => {}, touchHostActivity: () => {}, discoverAndLinkSession: async () => {},
    registerManagedStartedSession: () => {}, ensureManagedSessionHeartbeat: () => {},
    freshDeliveryStartVerdict: async () => ({ kind: "start" }),
    findLiveTmuxForConversation: async () => opts.live ?? null,
    readConfig: () => ({ convex_url: "https://x.convex.cloud", auth_token: "t" }),
    fetchExport: async () => ({ conversation: { agent_type: "claude_code" }, messages: [] }),
    regenerationCwd: async () => repo,
    recoverBlankCodexForDelivery: async () => false,
    placeFreshDeliverySession: () => ({ kind: "ok", cwd: repo }),
    // The command was reported when it was refused, so the server grants it to nobody again.
    requestCommandClaim: async (_site: string, _token: string, id: string) => { claims.push(id); return { claimed: false, reason: "already_executed" }; },
    postCommandResult: async (_site: string, _token: string, id: string, _result?: string, error?: string) => { reports.push({ id, error }); },
    createWorktree: async (_root: string, name: string) => {
      const made = opts.worktree?.() ?? { worktreeName: name, worktreeBranch: name, worktreePath: path.join(repo, ".worktrees", name), portIndex: 7 };
      if ("worktreePath" in made) mkdirSync(made.worktreePath as string, { recursive: true });
      return made;
    },
    tmuxExec: async (args: string[]) => { if (args[0] === "new-session") panes.push(args[args.indexOf("-c") + 1]); return ""; },
    typeIntoPane: async (_: string, text: string) => { typed.push(text); },
    syncServiceRef: {
      setSessionError: async (_: string, error: string) => { errors.push(error); },
      // Both reads of the conversation's account fail: a launch that asks the server runs on the default login.
      getProjectInfo: async () => { throw new Error("offline"); },
      pinForResume: async () => { throw new Error("offline"); },
      claimConversationForStart: async () => ({ won: true }),
      claimSession: async () => {}, registerManagedSession: async () => {},
    },
  });
  return {
    typed, panes, errors, reports, claims,
    deliver: () => cut.startFreshSessionForDelivery(conv) as Promise<{ tmuxSession: string; worktreePath?: string } | null>,
    start: async (id: string, args: object) => {
      cut.primedClaims.set(id, Promise.resolve({ claimed: true }));
      await cut.executeCommandBatch([{ id, command: "start_session", args: JSON.stringify(args) }], { convex_url: "https://x.convex.cloud", auth_token: "t" }, "TEST");
    },
  };
}

const held = async (run: Promise<unknown>) => {
  const err = await run.then(() => null, (e) => e);
  expect(err).toBeInstanceOf(BlankStartHoldError);
  return err as BlankStartHoldError;
};

describe("the first message of a spawn refused for its account", () => {
  test("is held with how to get it sent, and starts nothing on the default login", async () => {
    const d = await daemon();
    await d.start("cmd-1", spawnArgs("nope"));
    const hold = await held(d.deliver());
    expect(hold.holdReason).toBe(
      'no saved account named "nope" on this machine (saved: none). Sign into it, then run: cast accounts save nope; it is sent within 5 minutes of signing in',
    );
    expect(hold.recheckMs).toBe(BLANK_START_HOLD_RECHECK_MS);
    expect(BLANK_START_HOLD_RECHECK_MS).toBe(5 * 60_000);
    expect(d.errors.at(-1)).toStartWith('Not started: no saved account named "nope"');
    expect(d.reports).toEqual([{ id: "cmd-1", error: expect.stringMatching(/^Not started: no saved account/) }]);
    expect(d.panes).toEqual([]);
  });

  test("starts an isolated spawn in its worktree, with its model, effort and definition, once it is signed in", async () => {
    const d = await daemon();
    await d.start("cmd-1", spawnArgs("late", {
      isolated: true, worktree_name: "fix-login", model: "opus", effort: "high",
      definition: { name: "reviewer", description: "Reviews", system_prompt: "Review only.", disallowed_tools: ["Bash", "Write"] },
    }));
    await held(d.deliver());
    expect(isolatedStartOf(conv)).toBeNull();
    signIn("late");
    const entry = await d.deliver();
    const worktree = path.join(repo, ".worktrees", "fix-login");
    expect(entry?.worktreePath).toBe(worktree);
    expect(d.panes).toEqual([worktree]);
    expect(d.typed).toHaveLength(1);
    expect(d.typed[0]).toMatch(/--model '?opus/);
    expect(d.typed[0]).toContain("--effort high");
    expect(d.typed[0]).toContain(`--session-id ${SESSION}`);
    expect(d.typed[0]).toContain("'--disallowedTools' 'Bash' 'Write'");
    const prompt = /--append-system-prompt "\$\(cat ([^);]+)/.exec(d.typed[0]);
    expect(readFileSync(prompt![1], "utf8")).toContain("Review only.");
    // Reported again under its own id, which is what stamps the worktree on the conversation.
    expect(d.reports.at(-1)).toEqual({ id: "cmd-1", error: undefined });
    expect(d.claims).toEqual([]);
  });

  test("starts on the account it named even when the server cannot say which that is", async () => {
    const d = await daemon();
    await d.start("cmd-1", spawnArgs("late"));
    signIn("late");
    await d.deliver();
    expect(accountSourcePrefix("late")).not.toBe("");
    expect(d.typed).toEqual([expect.stringContaining(accountSourcePrefix("late"))]);
  });

  test("is held for a worktree its runner recorded too, until the account can be used", async () => {
    const d = await daemon();
    recordIsolatedStart(conv, "fix-login");
    await d.start("cmd-1", spawnArgs("late", { isolated: true, worktree_name: "fix-login" }));
    expect((await held(d.deliver())).holdReason).toContain("within 5 minutes of signing in");
    signIn("late");
    expect((await d.deliver())?.worktreePath).toEndWith("fix-login");
  });

  test("stays held, and is tried again, when the saved start does not come up", async () => {
    let full = true;
    const d = await daemon({ worktree: () => (full ? { error: "no space" } : { worktreeName: "w", worktreeBranch: "w", worktreePath: path.join(repo, "w"), portIndex: 1 }) });
    await d.start("cmd-1", spawnArgs("late", { isolated: true, worktree_name: "w" }));
    signIn("late");
    expect((await held(d.deliver())).holdReason).toBe("its start did not come up; it is tried again within 5 minutes");
    expect(d.errors.at(-1)).toContain("could not make worktree w");
    expect(d.panes).toEqual([]);
    full = false;
    expect((await d.deliver())?.worktreePath).toBe(path.join(repo, "w"));
  });

  test("runs the saved start once when two messages wait", async () => {
    const d = await daemon();
    await d.start("cmd-1", spawnArgs("late"));
    signIn("late");
    const both = await Promise.allSettled([d.deliver(), d.deliver()]);
    expect(both.map((r) => r.status).sort()).toEqual(["fulfilled", "rejected"]);
    expect(d.panes).toHaveLength(1);
  });

  test("goes to a live session the conversation already has", async () => {
    const live = { tmuxSession: "cc-claude-live" };
    const d = await daemon({ live });
    await d.start("cmd-1", spawnArgs("nope"));
    expect(await d.deliver()).toBe(live as never);
    expect(d.panes).toEqual([]);
  });

  test("a conversation no start was refused for still starts blank", async () => {
    const d = await daemon();
    expect((await d.deliver())?.tmuxSession).toStartWith("cc-claude-");
    expect(d.typed[0]).toContain("--session-id");
    expect(d.errors).toEqual([]);
  });
});

describe("the saved start", () => {
  const file = () => codecastPath("refused-account-starts.json");
  const saved = () => JSON.parse(readFileSync(file(), "utf8"));

  test("is kept, readable by its owner only, however old it is, until a start goes ahead", async () => {
    const { recordAccountStart, refusedStart } = await import("./accountStartHold.js");
    const now = Date.now;
    const old = `${conv}old`;
    const args = JSON.stringify(spawnArgs("nope"));
    try {
      Date.now = () => now() - 400 * 86_400_000;
      recordAccountStart(old, { id: "cmd-old", args });
    } finally {
      Date.now = now;
    }
    const d = await daemon();
    await d.start("cmd-1", spawnArgs("nope"));
    expect(saved()[old]).toEqual({ id: "cmd-old", args });
    expect(refusedStart(old)).toEqual({ id: "cmd-old", args });
    expect(statSync(file()).mode & 0o077).toBe(0);
    recordAccountStart(old, null);
    expect(Object.keys(saved())).not.toContain(old);
    expect(saved()[conv].id).toBe("cmd-1");
  });

  test("is forgotten when a later start goes ahead without requiring the account", async () => {
    const d = await daemon();
    await d.start("cmd-1", spawnArgs("nope"));
    expect(startAccountProblem(spawnArgs("nope"))).not.toBeNull();
    await d.start("cmd-2", { ...spawnArgs("nope"), cc_account_required: undefined });
    expect(d.panes).toHaveLength(1);
    expect(existsSync(file()) && conv in saved()).toBe(false);
  });
});
