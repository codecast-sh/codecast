// A spawn on an account with no saved login was refused by start_session, and seconds later the delivery of its first
// message started it anyway, on the machine's default login. The daemon needs a boot to reach these paths, so its own
// functions run here cut from its source: the refusal, the delivery start, and the command batch that runs the saved
// start again, down to the command typed into the pane. Only the lookups, the server and tmux are stand-ins.
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, statSync } from "node:fs";
import * as path from "node:path";
import { carriedStart, recordAccountStart, refuseAccountStart, refusedStart, replayStop } from "./accountStartHold.js";
import { accountSourcePrefix, removeAccountToken, startAccountProblem, writeAccountToken } from "./ccAccounts.js";
import { codecastPath } from "./codecastDir.js";
import { isolatedStartOf, isolatedWorktree, recordIsolatedStart } from "./isolatedStart.js";
import { PendingDeliveryHeldError } from "./pendingDeliveryAdmission.js";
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

async function daemon(opts: { live?: object; worktree?: (root: string) => object | Promise<object>; pane?: () => Promise<void>; lookup?: () => Promise<void>; missingAgent?: () => Promise<void>; typing?: () => Promise<void>; sdk?: boolean; elsewhere?: boolean; codexServer?: boolean } = {}) {
  const typed: string[] = [];
  const panes: string[] = [];
  const errors: string[] = [];
  const reports: Array<{ id: string; error?: string }> = [];
  const claims: string[] = [];
  const cleared: string[] = [];
  const hosts: string[] = [];
  /** The Codex app server's threads, by conversation. */
  const threads = new Map<string, string>();
  /** The teardowns a kill ran, each with the panes open by then. */
  const kills: string[][] = [];
  const results: Record<string, unknown> = {};
  const cut = await cutDaemon([
    "startFreshSessionForDelivery", "launchBlankAgentPane", "blankLaunchAccount", "executeCommandBatch", "executeRemoteCommand",
    "forgetProcessedCommand", "primeCommandClaims", "takePrimedClaim", "agentSwitchConversationId", "sessionStartConversationId",
    "refusedStartRun", "SAFE_ARG_RE", "buildBlankLaunchArgs", "sanitizeBinaryArgs", "validatePath", "getInitialManagedSessionId", "startedSessionGuard",
  ], {
    processedCommandIds: new Set(), processedPollCommandIds: new Set(), DETACHED_COMMANDS: new Set(), OUTCOME_LOGGED_COMMANDS: new Set(),
    primedClaims: new Map(), pendingAgentSwitches: new Map(), pendingSessionStarts: new Map(), startedSessionTmux: new Map(),
    CONFIG_DIR: codecastPath("."), TMUX_SIZE_ARGS: [], activeConfig: null,
    claudeSdkBackend: opts.sdk ? { owns: () => hosts.length > 0, stop: async () => {} } : null, sdkBackendRefusal: async () => null,
    turnClaims: () => ({ releaseConversation: () => {} }), startClaudeSdkSession: async ({ cwd }: { cwd: string }) => { hosts.push(cwd); },
    ownedByAnotherDevice: () => opts.elsewhere === true, deviceId: () => "device-1", killLocalPanesForConversation: async () => 0, discardPrimedClaim: () => {},
    log: () => {}, logDelivery: () => {}, logConvexFailure: () => {}, commandLogContext: () => "", dropClaim: () => {}, holdClaim: () => {},
    cloudAgents: { start: async () => null, forConversation: () => null }, refuseMissingAgent: async () => { await opts.missingAgent?.(); }, stableLaunchOptions: () => null,
    launchScopeRefusal: () => null, claudeProfileLaunchFor: async () => null, hasTmux: () => true, isRemoteDevice: () => false, codexAppServerInstance: null,
    teardownConversationBackendsLive: async (id: string) => { cut.startedSessionTmux.delete(id); return {}; },
    appServerConversations: threads, registerAppServerConversation: (id: string, thread: string) => { threads.set(id, thread); },
    readyCodexAppServer: async () => (opts.codexServer ? { threadStart: async () => ({ thread: { id: "thread-1" } }) } : null),
    buildCodexStableContext: async () => null, startCodexThreadThenRecordStableContext: (start: () => Promise<unknown>) => start(), replyStreamFragment: async () => "", waitingLaunchPrompt: async () => null,
    markLaunched: () => {}, disclaimPrefix: () => "", chooseClaudeBackend: () => (opts.sdk ? "sdk" : "tmux"), ensureStableHookForLaunch: () => {},
    setTmuxSessionOption: async () => {}, stampCodexPaneAccount: async () => {}, touchHostActivity: () => {}, discoverAndLinkSession: async () => {},
    USER_RESUME: {}, STARTED_SESSION_BOOT_WINDOW_MS: 120_000, mayReconstituteResumeTranscript: () => true, claudeProfileProblem: async () => undefined, folderFetchFailures: { forgetConversation: () => {} },
    backendSwitchHeld: () => false, cancelBackendSwitch: async () => {}, killConversationBackends: async () => { kills.push([...panes]); return { result: "killed" }; },
    resumeInFlight: new Map(), conversationResumeFailures: new Map(), restartingSessionIds: new Map(), resumeFatalReasons: new Map(),
    CONVERSATION_RESUME_MAX_FAILURES: 3, CONVERSATION_RESUME_COOLDOWN_MS: 60_000, readTitleCache: () => ({}),
    resumeOrRepair: async (_: string, resume: () => Promise<boolean>, repair: () => Promise<boolean>) => ((await resume()) || (await repair()) ? "resumed" : null),
    resolveResumeCwdOrRefuse: async () => repo, clearConversationDeliveryAndResumeState: async (id: string) => { cleared.push(id); },
    // No transcript of the session is here, and the server has none to rebuild it from.
    autoResumeSession: async () => false, repairAndResumeSession: async () => false,
    registerManagedStartedSession: () => {}, ensureManagedSessionHeartbeat: () => {},
    freshDeliveryStartVerdict: async () => ({ kind: "start" }),
    findLiveTmuxForConversation: async () => { await opts.lookup?.(); return opts.live ?? null; },
    readConfig: () => ({ convex_url: "https://x.convex.cloud", auth_token: "t" }),
    fetchExport: async () => ({ conversation: { agent_type: "claude_code" }, messages: [] }),
    regenerationCwd: async () => repo,
    recoverBlankCodexForDelivery: async () => false,
    placeFreshDeliverySession: () => ({ kind: "ok", cwd: repo }),
    // The command was reported when it was refused, so the server grants it to nobody again.
    requestCommandClaim: async (_site: string, _token: string, id: string) => { claims.push(id); return { claimed: false, reason: "already_executed" }; },
    postCommandResult: async (_site: string, _token: string, id: string, result?: string, error?: string) => { reports.push({ id, error }); results[id] = result && JSON.parse(result); },
    createWorktree: async (root: string, name: string) => {
      const made = (await opts.worktree?.(root)) ?? { worktreeName: name, worktreeBranch: name, worktreePath: path.join(root, ".worktrees", name), portIndex: 7 };
      if ("worktreePath" in made) mkdirSync(made.worktreePath as string, { recursive: true });
      return made;
    },
    tmuxExec: async (args: string[]) => {
      if (args[0] !== "new-session") return "";
      await opts.pane?.();
      panes.push(args[args.indexOf("-c") + 1]);
      return "";
    },
    typeIntoPane: async (_: string, text: string) => { await opts.typing?.(); typed.push(text); },
    syncServiceRef: {
      setSessionError: async (_: string, error: string) => { errors.push(error); },
      // Both reads of the conversation's account fail: a launch that asks the server runs on the default login.
      getProjectInfo: async () => { throw new Error("offline"); },
      pinForResume: async () => { throw new Error("offline"); },
      getConversationOwnerInfo: async () => ({ ownerDeviceId: "device-2" }),
      claimConversationForStart: async () => ({ won: true }),
      claimSession: async () => {}, registerManagedSession: async () => {}, createSessionNotification: async () => {}, markSessionActive: async () => {}, updateSessionAgentStatus: async () => {},
    },
  });
  const batch = async (cmds: Array<{ id: string; command: string; args: string }>) => {
    for (const cmd of cmds) cut.primedClaims.set(cmd.id, Promise.resolve({ claimed: true }));
    await cut.executeCommandBatch(cmds, { convex_url: "https://x.convex.cloud", auth_token: "t" }, "TEST");
  };
  return {
    typed, panes, hosts, threads, errors, reports, claims, cleared, kills, results, restarting: cut.restartingSessionIds as Map<string, number>,
    deliver: () => cut.startFreshSessionForDelivery(conv) as Promise<{ tmuxSession: string; worktreePath?: string } | null>,
    start: (id: string, args: object) => batch([{ id, command: "start_session", args: JSON.stringify(args) }]),
    kill: (id: string, cause: string, ...others: string[]) => batch([conv, ...others].map((conversation_id, i) => (
      { id: i ? `${id}-${i}` : id, command: "kill_session", args: JSON.stringify({ conversation_id, session_id: SESSION, cause }) }))),
    blank: () => cut.launchBlankAgentPane({ conversationId: conv, agentType: "claude", cwd: repo, config: null }) as Promise<unknown>,
    /** The commands a Restart or a resume of the conversation sends (conversations.ts enqueueKillAndResume, daemonCommandUtils.ts). */
    resume: async (id: string, more: object = {}, kill = true, cause = "restart") => {
      const target = { conversation_id: conv, session_id: SESSION };
      await batch([
        ...(kill ? [{ id: `${id}-kill`, command: "kill_session", args: JSON.stringify({ ...target, cause }) }] : []),
        { id, command: "resume_session", args: JSON.stringify({ ...target, project_path: repo, agent_type: "claude_code", ...more }) },
      ]);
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

  test("runs the saved start once when a second message comes while it is starting", async () => {
    const starting = Promise.withResolvers<void>();
    const go = Promise.withResolvers<void>();
    let worktrees = 0;
    const d = await daemon({ worktree: async () => {
      const name = `w${++worktrees}`;
      starting.resolve();
      if (worktrees === 1) await go.promise;
      return { worktreeName: name, worktreeBranch: name, worktreePath: path.join(repo, name), portIndex: worktrees };
    } });
    await d.start("cmd-1", spawnArgs("late", { isolated: true, worktree_name: "w" }));
    signIn("late");
    const first = d.deliver();
    await starting.promise;
    const second = await d.deliver().then(() => null, (e) => e);
    go.resolve();
    expect((await first)?.worktreePath).toBe(path.join(repo, "w1"));
    expect(worktrees).toBe(1);
    expect(d.panes).toEqual([path.join(repo, "w1")]);
    expect(second).toBeInstanceOf(PendingDeliveryHeldError);
  });

  test("leaves no saved start once it is delivered", async () => {
    const d = await daemon();
    await d.start("cmd-1", spawnArgs("late"));
    expect(refusedStart(conv)?.id).toBe("cmd-1");
    signIn("late");
    await d.deliver();
    expect(refusedStart(conv)).toBeNull();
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

const isolated = () => spawnArgs("late", {
  isolated: true, worktree_name: "fix-login", model: "opus", effort: "high",
  definition: { name: "reviewer", description: "Reviews", system_prompt: "Review only.", disallowed_tools: ["Bash", "Write"] },
});

describe("a restart of a spawn refused for its account", () => {
  const routes: Array<[string, object, boolean]> = [
    ["Restart and cast restart", {}, true],
    ["cast restart --repair", { force_reconstitute: true }, true],
    ["cast resume", {}, false],
  ];

  for (const [route, more, kill] of routes) {
    test(`${route}, before it is signed in: says why, starts nothing and keeps the saved start`, async () => {
      const d = await daemon();
      await d.start("cmd-1", isolated());
      // More often than the resume path takes failures before it stops trying.
      for (const id of ["cmd-2", "cmd-3", "cmd-4", "cmd-5"]) {
        await d.resume(id, more, kill);
        expect(d.reports.at(-1)).toEqual({ id, error: expect.stringMatching(/^no saved account named "late" on this machine/) });
      }
      expect(d.panes).toEqual([]);
      expect(d.restarting.size).toBe(0);
      expect(refusedStart(conv)?.id).toBe("cmd-1");
      signIn("late");
      await d.resume("cmd-6", more, kill);
      expect(d.panes).toEqual([path.join(repo, ".worktrees", "fix-login")]);
    });

    test(`${route}, once it is signed in: runs the saved start`, async () => {
      const d = await daemon();
      await d.start("cmd-1", isolated());
      signIn("late");
      await d.resume("cmd-2", more, kill);
      expect(d.panes).toEqual([path.join(repo, ".worktrees", "fix-login")]);
      expect(d.typed).toEqual([expect.stringContaining(accountSourcePrefix("late"))]);
      expect(d.typed[0]).toMatch(/--model '?opus/);
      expect(d.typed[0]).toContain("'--disallowedTools' 'Bash' 'Write'");
      expect(d.reports.slice(-2)).toEqual([{ id: "cmd-1", error: undefined }, { id: "cmd-2", error: undefined }]);
      expect(d.results["cmd-2"]).toEqual({ started_fresh: true, tmux_session: expect.stringMatching(/^cc-claude-/) });
      expect(d.cleared).toEqual([conv]); // so a message that was held or gave up goes to the new pane
      expect(d.restarting.size).toBe(0);
      expect(refusedStart(conv)).toBeNull();
    });
  }

  test("a conversation no start was refused for still restarts blank", async () => {
    const d = await daemon();
    await d.resume("cmd-1");
    expect(d.panes).toEqual([repo]);
    expect(d.results["cmd-1"]).toMatchObject({ started_fresh: true });
  });
});

describe("a switch of a spawn refused for its account", () => {
  const other = () => {
    const folder = path.join(codecastPath("."), "other");
    mkdirSync(folder, { recursive: true });
    execFileSync("git", ["init", "-q", folder]);
    return folder;
  };
  const target = () => ({ conversation_id: conv, agent_type: "claude" });
  // What each switch sends (conversations.ts reconfigureSession and switchSessionProject): nothing of how it was spawned.
  const switches: Array<[string, (d: Awaited<ReturnType<typeof daemon>>) => Promise<string>, RegExp]> = [
    ["a model change", async (d) => {
      await d.start("cmd-2", { ...target(), session_id: SESSION, project_path: repo, model: "sonnet" });
      return repo;
    }, /--model '?sonnet/],
    ["a project switch", async (d) => {
      const folder = other();
      await d.kill("cmd-2-kill", "switch_project");
      await d.start("cmd-2", { ...target(), project_path: folder });
      return folder;
    }, /--model '?opus/],
  ];

  for (const [name, run, model] of switches) {
    for (const signedIn of [false, true]) {
      test(`${name}, ${signedIn ? "once" : "before"} it is signed in: keeps its worktree, definition and effort`, async () => {
        const d = await daemon();
        await d.start("cmd-1", isolated());
        if (signedIn) signIn("late");
        const folder = await run(d);
        expect(d.reports.at(-1)).toEqual({ id: "cmd-2", error: undefined });
        expect(d.panes).toEqual([path.join(folder, ".worktrees", "fix-login")]);
        expect(d.typed[0]).toMatch(model);
        expect(d.typed[0]).toContain("--effort high");
        expect(d.typed[0]).toContain("'--disallowedTools' 'Bash' 'Write'");
        expect(refusedStart(conv)).toBeNull();
      });
    }
  }

  test("leaves the saved start when the new one does not come up", async () => {
    let full = true;
    const d = await daemon({ worktree: () => (full ? { error: "no space" } : { worktreeName: "w", worktreeBranch: "w", worktreePath: path.join(repo, "w"), portIndex: 1 }) });
    await d.start("cmd-1", isolated());
    await d.start("cmd-2", { ...target(), project_path: repo, model: "sonnet" });
    expect(d.reports.at(-1)?.error).toContain("could not make worktree fix-login");
    expect(d.panes).toEqual([]);
    expect(refusedStart(conv)?.id).toBe("cmd-1");
    full = false;
    signIn("late");
    await d.deliver();
    expect(d.panes).toEqual([path.join(repo, "w")]);
  });

  test("saves the whole start again when the new one is refused for an account too", async () => {
    const d = await daemon();
    await d.start("cmd-1", isolated());
    await d.start("cmd-2", spawnArgs("later", { model: "sonnet" }));
    expect(refusedStart(conv)?.id).toBe("cmd-2");
    expect(JSON.parse(refusedStart(conv)!.args)).toEqual({ ...isolated(), cc_account: "later", model: "sonnet" });
  });

  test("to another agent carries no model or effort", async () => {
    const d = await daemon();
    await d.start("cmd-1", isolated());
    const { isolated: own, worktree_name, definition } = isolated() as Record<string, unknown>;
    const start = { conversation_id: conv, agent_type: "codex", project_path: repo };
    expect(carriedStart(JSON.stringify(start))).toEqual({ ...start, isolated: own, worktree_name, definition });
    expect(d.panes).toEqual([]);
  });
});

describe("while the saved start is running again", () => {
  /** A held spawn whose replay waits inside createWorktree, or as its pane opens, until `go`. */
  const replaying = async (at: "worktree" | "pane" = "worktree", sdk = false) => {
    const reached = Promise.withResolvers<void>();
    const go = Promise.withResolvers<void>();
    let first = true;
    const wait = async () => {
      if (!first) return;
      first = false;
      reached.resolve();
      await go.promise;
    };
    const d = await daemon(at === "pane" ? { pane: wait } : { sdk, worktree: async () => {
      await wait();
      return { worktreeName: "w", worktreeBranch: "w", worktreePath: path.join(repo, "w"), portIndex: 1 };
    } });
    await d.start("cmd-1", isolated());
    signIn("late");
    const delivery = d.deliver().then((entry) => ({ entry, err: null }), (err) => ({ entry: null, err }));
    await reached.promise;
    return { d, go: go.resolve, delivery };
  };

  for (const sdk of [false, true]) test(`a kill stops it before its ${sdk ? "Agent SDK host" : "pane"} opens, and keeps the saved start`, async () => {
    const { d, go, delivery } = await replaying("worktree", sdk);
    const kill = d.kill("cmd-2", "killSession");
    await Bun.sleep(20);
    expect(d.reports.map((r) => r.id)).toEqual(["cmd-1"]); // nothing is said to be killed while it may still open
    go();
    await kill;
    expect((await delivery).err).toBeInstanceOf(BlankStartHoldError);
    expect([...d.panes, ...d.hosts]).toEqual([]);
    expect(d.reports.at(-1)).toEqual({ id: "cmd-2", error: undefined });
    expect(refusedStart(conv)?.id).toBe("cmd-1");
  });

  test("a kill that comes as its pane opens tears that pane down", async () => {
    const { d, go, delivery } = await replaying("pane");
    const kill = d.kill("cmd-2", "killSession");
    await Bun.sleep(20);
    expect(d.kills).toEqual([]);
    go();
    await Promise.all([kill, delivery]);
    expect(d.kills).toEqual([[path.join(repo, ".worktrees", "fix-login")]]);
  });

  for (const [route, more, kill, cause] of [["Restart", {}, true, "restart"], ["Repair", { force_reconstitute: true }, true, "repair"], ["cast resume", {}, false, ""]] as const) {
    test(`${route} says the session is already starting, and leaves it to`, async () => {
      const { d, go, delivery } = await replaying();
      await d.resume("cmd-2", more, kill, cause);
      expect(d.reports.at(-1)).toEqual({ id: "cmd-2", error: "the session is already starting" });
      expect(d.kills).toEqual([]);
      go();
      expect((await delivery).entry?.worktreePath).toBe(path.join(repo, "w"));
      expect(d.panes).toEqual([path.join(repo, "w")]);
    });
  }

  test("cast restart stops it and runs it again", async () => {
    const { d, go, delivery } = await replaying();
    const restart = d.resume("cmd-2", {}, true, "kill_and_resume");
    await Bun.sleep(20);
    go();
    await Promise.all([restart, delivery]);
    expect(d.panes).toEqual([path.join(repo, "w")]);
    expect(d.reports.at(-1)).toEqual({ id: "cmd-2", error: undefined });
    expect(refusedStart(conv)).toBeNull();
  });

  test("a switch takes its place", async () => {
    const { d, go, delivery } = await replaying();
    const start = d.start("cmd-2", { conversation_id: conv, agent_type: "claude", project_path: repo, model: "sonnet" });
    await Bun.sleep(20);
    go();
    await Promise.all([start, delivery]);
    expect(d.panes).toEqual([path.join(repo, "w")]);
    expect(d.typed).toEqual([expect.stringMatching(/--model '?sonnet/)]);
    expect(refusedStart(conv)).toBeNull();
  });

  for (const cause of ["killSession", "delete"]) test(`${cause === "delete" ? "a delete" : "a kill"} while a switch waits for it opens no pane`, async () => {
    const { d, go, delivery } = await replaying();
    const start = d.start("cmd-2", { conversation_id: conv, agent_type: "claude", project_path: repo, model: "sonnet" });
    await Bun.sleep(20);
    const kill = d.kill("cmd-3", cause);
    await Bun.sleep(20);
    go();
    await Promise.all([start, kill, delivery]);
    expect(d.reports.find((r) => r.id === "cmd-3")).toEqual({ id: "cmd-3", error: undefined });
    expect(d.reports.find((r) => r.id === "cmd-2")?.error).toBe("the session was stopped before it started");
    expect(d.panes).toEqual([]);
    if (cause === "delete") {
      expect(refusedStart(conv)).toBeNull();
      expect(d.errors).not.toContain("Not started: the session was stopped before it started");
      return;
    }
    await d.deliver(); // a kill is no ban: the next message starts what was last asked for
    expect(d.panes).toEqual([path.join(repo, "w")]);
    expect(d.typed).toEqual([expect.stringMatching(/--model '?sonnet/)]);
  });

  test("deleting the session stops it and forgets the saved start", async () => {
    const { d, go, delivery } = await replaying();
    const kill = d.kill("cmd-2", "delete");
    go();
    await Promise.all([kill, delivery]);
    expect(d.panes).toEqual([]);
    expect(refusedStart(conv)).toBeNull();
  });

  test("a delete holds when the replay is then refused for its account", async () => {
    const reached = Promise.withResolvers<void>();
    const go = Promise.withResolvers<void>();
    const d = await daemon({ missingAgent: async () => {
      if (!refusedStart(conv)) return;
      reached.resolve();
      await go.promise;
    } });
    await d.start("cmd-1", isolated());
    signIn("late");
    const delivery = d.deliver().then(() => null, (err) => err);
    await reached.promise;
    const kill = d.kill("cmd-2", "delete");
    await Bun.sleep(30); // the delete is waiting for the replay by now
    expect(refusedStart(conv)).toBeNull();
    removeAccountToken("late");
    go.resolve();
    await Promise.all([kill, delivery]);
    expect(d.reports.find((r, i) => i > 0 && r.id === "cmd-1")?.error).toContain('no saved account named "late"');
    expect(refusedStart(conv)).toBeNull();
  });
});

describe("a saved start that never finishes running again", () => {
  const STILL_ENDING = "the session's earlier start is still ending; try again in a minute";
  const waitMs = replayStop.waitMs;
  beforeEach(() => { replayStop.waitMs = 50; });
  afterEach(() => { replayStop.waitMs = waitMs; });

  /** A held spawn whose replay hangs in createWorktree, or as it types into its open pane, until `go`. */
  const hung = async (at: "worktree" | "typing" = "worktree", codexServer = false) => {
    const reached = Promise.withResolvers<void>();
    const go = Promise.withResolvers<void>();
    const hang = async () => { reached.resolve(); await go.promise; };
    const d = await daemon(at === "typing" ? { typing: hang, codexServer } : { worktree: async () => {
      await hang();
      return { worktreeName: "w", worktreeBranch: "w", worktreePath: path.join(repo, "w"), portIndex: 1 };
    } });
    await d.start("cmd-1", isolated());
    signIn("late");
    const delivery = d.deliver().then(() => null, (err) => err);
    await reached.promise;
    return { d, delivery, go: go.resolve };
  };

  test("is waited for 30 seconds", () => expect(waitMs).toBe(30_000));

  test("does not keep a kill waiting, nor the kill behind it, and opens nothing later", async () => {
    const { d, go, delivery } = await hung();
    await d.kill("cmd-2", "killSession", `${conv}other`);
    expect(d.reports.slice(1)).toEqual([{ id: "cmd-2", error: STILL_ENDING }, { id: "cmd-2-1", error: undefined }]);
    expect(refusedStart(conv)?.id).toBe("cmd-1");
    go();
    expect(await delivery).toBeInstanceOf(BlankStartHoldError);
    expect(d.panes).toEqual([]);
  });

  test("does not keep a switch waiting: it says so on the session and starts nothing", async () => {
    const { d, go, delivery } = await hung();
    await d.start("cmd-2", { conversation_id: conv, agent_type: "claude", project_path: repo, model: "sonnet" });
    expect(d.reports.at(-1)).toEqual({ id: "cmd-2", error: STILL_ENDING });
    expect(d.errors.at(-1)).toBe(`Not started: ${STILL_ENDING}`);
    go();
    await delivery;
    expect(d.panes).toEqual([]);
  });

  test("gives way to the switch it kept waiting: the next message starts the project and model last asked for", async () => {
    const other = path.join(codecastPath("."), "other");
    mkdirSync(other, { recursive: true });
    execFileSync("git", ["init", "-q", other]);
    let first = true;
    const reached = Promise.withResolvers<void>();
    const go = Promise.withResolvers<void>();
    const d = await daemon({ worktree: async (root) => {
      if (first) {
        first = false;
        reached.resolve();
        await go.promise;
      }
      return { worktreeName: "w", worktreeBranch: "w", worktreePath: path.join(root, "w"), portIndex: 1 };
    } });
    await d.start("cmd-1", isolated());
    signIn("late");
    const delivery = d.deliver().then(() => null, (err) => err);
    await reached.promise;
    // As a switch sends it: it names no account, so nothing holds it for one.
    await d.start("cmd-2", { conversation_id: conv, agent_type: "claude", project_path: other, model: "sonnet" });
    expect(d.reports.at(-1)).toEqual({ id: "cmd-2", error: STILL_ENDING });
    expect(refusedStart(conv)?.id).toBe("cmd-2");
    go.resolve();
    expect(await delivery).toBeInstanceOf(BlankStartHoldError);
    expect(d.panes).toEqual([]);
    await d.deliver();
    expect(d.panes).toEqual([path.join(other, "w")]);
    expect(d.typed).toEqual([expect.stringMatching(/--model '?sonnet/)]);
    expect(d.reports.at(-1)).toEqual({ id: "cmd-2", error: undefined });
    expect(refusedStart(conv)).toBeNull();
  });

  for (const [to, more, command] of [
    ["model", { agent_type: "claude", model: "sonnet" }, /--model '?sonnet/],
    ["agent", { agent_type: "codex" }, /\bcodex\b/],
  ] as const) test(`gives way to a switch of ${to} that gave up as its session was opening`, async () => {
    const { d, go, delivery } = await hung("typing");
    await d.start("cmd-2", { conversation_id: conv, project_path: repo, ...more });
    expect(d.reports.at(-1)).toEqual({ id: "cmd-2", error: STILL_ENDING });
    expect(d.panes).toHaveLength(1);
    go();
    expect(await delivery).not.toBeInstanceOf(Error);
    // The old start came up first; the switch then replaced it, before the message went to either.
    expect(d.typed).toEqual([expect.stringMatching(/--model '?opus/), expect.stringMatching(command)]);
    expect(d.reports.slice(-2)).toEqual([{ id: "cmd-1", error: undefined }, { id: "cmd-2", error: undefined }]);
    expect(refusedStart(conv)).toBeNull();
  });

  test("gives way to a switch to Codex on its app server, which has no pane", async () => {
    const { d, go, delivery } = await hung("typing", true);
    await d.start("cmd-2", { conversation_id: conv, project_path: repo, agent_type: "codex" });
    go();
    expect(await delivery).toBeNull();
    expect(d.threads.get(conv)).toBe("thread-1");
    expect(d.typed).toHaveLength(1);
    expect(d.reports.at(-1)).toEqual({ id: "cmd-2", error: undefined });
    expect(refusedStart(conv)).toBeNull();
  });

  test("does not start that switch when the session is killed since", async () => {
    const { d, go, delivery } = await hung("typing");
    await d.start("cmd-2", { conversation_id: conv, agent_type: "claude", project_path: repo, model: "sonnet" });
    await d.kill("cmd-3", "killSession");
    expect(d.reports.at(-1)).toEqual({ id: "cmd-3", error: undefined });
    go();
    expect(await delivery).toBeInstanceOf(BlankStartHoldError);
    expect(d.panes).toHaveLength(1); // the one the kill tore down
    expect(refusedStart(conv)?.id).toBe("cmd-2");
  });

  test("does not put its own start back over the switch's when it is refused as it ends", async () => {
    const reached = Promise.withResolvers<void>();
    const go = Promise.withResolvers<void>();
    const d = await daemon({ missingAgent: async () => {
      if (!refusedStart(conv)) return;
      reached.resolve();
      await go.promise;
    } });
    await d.start("cmd-1", isolated());
    signIn("late");
    const delivery = d.deliver().then(() => null, (err) => err);
    await reached.promise;
    await d.start("cmd-2", { conversation_id: conv, agent_type: "claude", project_path: repo, model: "sonnet" });
    removeAccountToken("late");
    go.resolve();
    await delivery;
    expect(d.reports.at(-1)?.error).toContain('no saved account named "late"');
    expect(refusedStart(conv)?.id).toBe("cmd-2");
  });

  test("is forgotten at once when its session is deleted, and is not saved again as it ends", async () => {
    replayStop.waitMs = 200;
    const { d, go, delivery } = await hung();
    const kill = d.kill("cmd-2", "delete");
    await Bun.sleep(30);
    expect(d.reports.map((r) => r.id)).toEqual(["cmd-1"]); // still waiting
    expect(refusedStart(conv)).toBeNull();
    expect(readFileSync(codecastPath("refused-account-starts.json"), "utf8")).not.toContain(conv);
    await kill;
    expect(d.reports.at(-1)).toEqual({ id: "cmd-2", error: STILL_ENDING });
    go();
    expect(await delivery).toBeInstanceOf(BlankStartHoldError);
    expect(refusedStart(conv)).toBeNull();
    expect(readFileSync(codecastPath("refused-account-starts.json"), "utf8")).not.toContain(conv);
    expect(d.panes).toEqual([]);
  });

  test("does not keep a kill from the pane it already opened", async () => {
    const { d, go, delivery } = await hung("typing");
    await d.kill("cmd-2", "killSession");
    expect(d.kills).toEqual([[path.join(repo, ".worktrees", "fix-login")]]);
    expect(d.reports.at(-1)).toEqual({ id: "cmd-2", error: undefined });
    go();
    await delivery;
  });
});

describe("a kill after a delivery begins, before the saved start runs again", () => {
  for (const cause of ["killSession", "delete"]) test(`${cause === "delete" ? "a delete" : "a kill"} opens no pane`, async () => {
    const reached = Promise.withResolvers<void>();
    const go = Promise.withResolvers<void>();
    let first = true;
    const d = await daemon({ lookup: async () => {
      if (!first) return;
      first = false;
      reached.resolve();
      await go.promise;
    } });
    await d.start("cmd-1", isolated());
    signIn("late");
    const delivery = d.deliver().then(() => null, (err) => err);
    await reached.promise;
    await d.kill("cmd-2", cause);
    expect(d.reports.at(-1)).toEqual({ id: "cmd-2", error: undefined });
    go.resolve();
    expect(await delivery).toBeInstanceOf(BlankStartHoldError);
    expect(d.panes).toEqual([]);
    expect(refusedStart(conv)?.id).toBe(cause === "delete" ? undefined : "cmd-1");
    if (cause === "delete") return;
    await d.deliver(); // a kill is no ban: the next message starts it
    expect(d.panes).toHaveLength(1);
  });
});

describe("the saved start", () => {
  const file = () => codecastPath("refused-account-starts.json");
  const saved = () => JSON.parse(readFileSync(file(), "utf8"));

  test("is kept, readable by its owner only, however old it is, until a start goes ahead", async () => {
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

  test("is removed with its session when another machine owns it by then", async () => {
    const d = await daemon({ elsewhere: true });
    await d.start("cmd-1", isolated());
    await d.kill("cmd-2", "delete");
    expect(d.kills).toEqual([]);
    expect(refusedStart(conv)).toBeNull();
  });

  test("is cleared once a start on the Agent SDK is up", async () => {
    const d = await daemon({ sdk: true });
    await d.start("cmd-1", isolated());
    await d.start("cmd-2", { conversation_id: conv, agent_type: "claude", project_path: repo });
    expect(d.hosts).toEqual([path.join(repo, ".worktrees", "fix-login")]);
    expect(refusedStart(conv)).toBeNull();
  });

  test("is removed with its session, and kept through any other kill", async () => {
    const d = await daemon();
    await d.start("cmd-1", isolated());
    await d.kill("cmd-2", "killSession");
    expect(saved()[conv].id).toBe("cmd-1");
    await d.kill("cmd-3", "delete");
    expect(readFileSync(file(), "utf8")).not.toContain(conv);
    expect(refusedStart(conv)).toBeNull();
  });

  test("is forgotten when a blank pane of the conversation opens", async () => {
    const d = await daemon();
    await d.start("cmd-1", spawnArgs("nope"));
    await d.blank();
    expect(d.panes).toEqual([repo]);
    expect(refusedStart(conv)).toBeNull();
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

describe("a refused start of a trigger's pinned run", () => {
  const refuse = (more: object) => {
    const said: string[] = [];
    const logged: string[] = [];
    const sync = { setSessionError: async (_id: string, error: string) => { said.push(error); } };
    const error = refuseAccountStart("cmd1", spawnArgs("gone", more), conv, sync, (line) => logged.push(line));
    return { error, said, logged };
  };

  test("tells the session's readers that the account is unavailable, never which, and the log keeps the name", () => {
    const pinned = refuse({ cc_pin_fixed: true });
    expect(pinned.error).toContain("the account this trigger is pinned to");
    expect([pinned.error, ...pinned.said].join(" ")).not.toContain("gone");
    expect(pinned.logged.join(" ")).toContain("gone");
    // A person's own account is theirs to read.
    expect(refuse({}).error).toContain('"gone"');
  });
});
