// The daemon's own start, delivery and command batch, cut from its source for the tests of a start refused for its account
// (accountStartHold): down to the command typed into the pane. Only the lookups, the server and tmux are stand-ins.
import { mkdirSync } from "node:fs";
import * as path from "node:path";
import { codecastPath } from "../codecastDir.js";
import { SwapHeldError } from "../herdTake.js";
import { cutDaemon } from "./cutDaemon.js";

export const ACCOUNT_START_SESSION = "11111111-2222-4333-8444-555555555555";
const SESSION = ACCOUNT_START_SESSION;

export type AccountStartOpts = { live?: object; worktree?: (root: string) => object | Promise<object>; pane?: () => Promise<void>; lookup?: () => Promise<void>; missingAgent?: () => Promise<void>; typing?: () => Promise<void>; sdk?: boolean; elsewhere?: boolean; codexServer?: boolean; offline?: boolean; handsBackTo?: string; projectInfo?: () => Promise<unknown>; resume?: () => Promise<boolean> };

/** A daemon for conversation `conv`, whose checkout is `repo`. */
export async function accountStartDaemon({ conv, repo }: { conv: string; repo: string }, opts: AccountStartOpts = {}) {
  const typed: string[] = [];
  const panes: string[] = [];
  const errors: string[] = [];
  const reports: Array<{ id: string; error?: string }> = [];
  const claims: string[] = [];
  const cleared: string[] = [];
  const hosts: string[] = [];
  /** The moved conversations this machine asked to hand back. */
  const handBacks: string[] = [];
  /** The Codex app server's threads, by conversation. */
  const threads = new Map<string, string>();
  /** The teardowns a kill ran, each with the panes open by then. */
  const kills: string[][] = [];
  const results: Record<string, unknown> = {};
  const cut = await cutDaemon([
    "startFreshSessionForDelivery", "missingPaneAgent", "launchBlankAgentPane", "blankLaunchAccount", "executeCommandBatch", "executeRemoteCommand",
    "forgetProcessedCommand", "primeCommandClaims", "takePrimedClaim", "agentSwitchConversationId", "sessionStartConversationId",
    "refusedStartRun", "SAFE_ARG_RE", "buildBlankLaunchArgs", "sanitizeBinaryArgs", "validatePath", "getInitialManagedSessionId", "startedSessionGuard", "noteStartedSession", "codexThreadStartDeps", "codexThreadBindDeps",
  ], {
    processedCommandIds: new Set(), processedPollCommandIds: new Set(), DETACHED_COMMANDS: new Set(), OUTCOME_LOGGED_COMMANDS: new Set(),
    primedClaims: new Map(), pendingAgentSwitches: new Map(), pendingSessionStarts: new Map(), startedSessionTmux: new Map(),
    CONFIG_DIR: codecastPath("."), TMUX_SIZE_ARGS: [], activeConfig: null, trackKnownValueCwd: () => {},
    claudeSdkBackend: opts.sdk ? { owns: () => hosts.length > 0, stop: async () => {} } : null, sdkBackendRefusal: async () => null,
    turnClaims: () => ({ releaseConversation: () => {} }), startClaudeSdkSession: async ({ cwd }: { cwd: string }) => { hosts.push(cwd); },
    ownedByAnotherDevice: () => opts.elsewhere === true, deviceId: () => "device-1", killLocalPanesForConversation: async () => 0, discardPrimedClaim: () => {},
    log: () => {}, logDelivery: () => {}, logConvexFailure: () => {}, commandLogContext: () => "", dropClaim: () => {}, holdClaim: () => {},
    cloudAgents: { start: async () => null, forConversation: () => null }, refuseMissingAgent: async () => { await opts.missingAgent?.(); }, stableLaunchOptions: () => null,
    launchScopeRefusal: () => null, claudeProfileLaunchFor: async () => null, hasTmux: () => true, isRemoteDevice: () => false, codexAppServerInstance: null,
    stopLocalSessionBackends: async () => {}, movePlan: async () => ({ stops: [] }), leaveInTmux: async () => [], stopOutsideTree: async () => [],
    teardownConversationBackendsLive: async (id: string) => { cut.startedSessionTmux.delete(id); return {}; },
    appServerConversations: threads, registerAppServerConversation: (id: string, thread: string) => { threads.set(id, thread); },
    readyCodexAppServer: async () => (opts.codexServer ? { threadStart: async () => ({ thread: { id: "thread-1" } }) } : null),
    buildCodexStableContext: async () => null, recordStableContext: async () => {}, startCodexThreadThenRecordStableContext: (start: () => Promise<unknown>) => start(), replyStreamFragment: async () => "", waitingLaunchPrompt: async () => null,
    markLaunched: () => {}, disclaimPrefix: () => "", chooseClaudeBackend: () => (opts.sdk ? "sdk" : "tmux"), ensureStableHookForLaunch: () => {},
    setTmuxSessionOption: async () => {}, stampCodexPaneAccount: async () => {}, touchHostActivity: () => {}, discoverAndLinkSession: async () => {},
    USER_RESUME: {}, STARTED_SESSION_BOOT_WINDOW_MS: 120_000, mayReconstituteResumeTranscript: () => true, claudeProfileProblem: async () => undefined, folderFetchFailures: { forgetConversation: () => {} },
    backendSwitchHeld: () => false, cancelBackendSwitch: async () => {}, killConversationBackends: async () => { kills.push([...panes]); return { result: "killed" }; },
    resumeInFlight: new Map(), conversationResumeFailures: new Map(), restartingSessionIds: new Map(), resumeFatalReasons: new Map(),
    CONVERSATION_RESUME_MAX_FAILURES: 3, CONVERSATION_RESUME_COOLDOWN_MS: 60_000, readTitleCache: () => ({}),
    resumeOrRepair: async (_: string, resume: () => Promise<boolean>, repair: () => Promise<boolean>) => ((await resume()) || (await repair()) ? "resumed" : null),
    resolveResumeCwdOrRefuse: async () => repo, clearConversationDeliveryAndResumeState: async (id: string) => { cleared.push(id); },
    // No transcript of the session is here, and the server has none to rebuild it from.
    autoResumeSession: async () => (opts.resume ? opts.resume() : false), SwapHeldError, repairAndResumeSession: async () => false, keepsUnsentTranscript: async () => false,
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
      // Neither read says the conversation's account: a launch that asks the server runs on the default login, with memory.
      getProjectInfo: async () => (opts.projectInfo ? opts.projectInfo() : { no_memory: false }),
      pinForResume: async () => { throw new Error("offline"); },
      getConversationOwnerInfo: async (_: string, o?: { strict?: boolean }) => { if (opts.offline && o?.strict) throw new Error("offline"); return { ownerDeviceId: "device-2" }; },
      handBackMove: async (id: string, commandId: string) => { handBacks.push(`${id} for ${commandId}`); return opts.handsBackTo ?? null; },
      claimConversationForStart: async () => ({ won: true }),
      claimSession: async () => {}, registerManagedSession: async () => {}, createSessionNotification: async () => {}, markSessionActive: async () => {}, updateSessionAgentStatus: async () => {},
    },
  });
  const batch = async (cmds: Array<{ id: string; command: string; args: string }>) => {
    for (const cmd of cmds) cut.primedClaims.set(cmd.id, Promise.resolve({ claimed: true }));
    await cut.executeCommandBatch(cmds, { convex_url: "https://x.convex.cloud", auth_token: "t" }, "TEST");
  };
  return {
    typed, panes, hosts, handBacks, threads, errors, reports, claims, cleared, kills, results, restarting: cut.restartingSessionIds as Map<string, number>,
    deliver: () => cut.startFreshSessionForDelivery(conv) as Promise<{ tmuxSession: string; worktreePath?: string } | null>,
    start: (id: string, args: object) => batch([{ id, command: "start_session", args: JSON.stringify(args) }]),
    kill: (id: string, cause: string, ...others: string[]) => batch([conv, ...others].map((conversation_id, i) => (
      { id: i ? `${id}-${i}` : id, command: "kill_session", args: JSON.stringify({ conversation_id, session_id: SESSION, cause }) }))),
    /** What the server sends the machine a session moved away from (sessionRelease.ts). */
    release: (id: string, more: object = {}) => batch([{ id, command: "release_session", args: JSON.stringify({ conversation_id: conv, session_id: SESSION, ...more }) }]),
    drop: (id: string, ids: string[]) => batch([{ id, command: "drop_start", args: JSON.stringify({ conversation_id: conv, ids }) }]),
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
