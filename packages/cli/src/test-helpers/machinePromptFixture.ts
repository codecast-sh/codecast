import { expect } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { randomUUID } from "node:crypto";
import { isMachineDeliveredMessage } from "../../../shared/contracts/machineMessages";
import { AGENT_CLIENTS, localAgentClient } from "../../../shared/contracts/agentClients";
import { authorizesTeardown } from "../../../shared/contracts/liveness";
import { isClaudeAutoContinueLine, isRecoveryContinueClientId, isUsageLimitDialog } from "../../../shared/contracts/apiErrorBanner";
import { PendingDeliveryHeldError, RetiredConversationHoldError, createDeliveryAdmission } from "../pendingDeliveryAdmission";
import { deadStartedPaneShell } from "../paneLaunch";
import { LaunchPromptCarriedError, transcriptHasUserPrompt } from "../launchPrompt";
import { clearPromptHolds, clearResumeFailures, consumeUserRetryDedup, explainParkedRow, holdConversationForPrompt, isForcedPastDialog, isLateResend, isMachineSent, knownResumeFailure, noteResumeFailure, resumeFailureCause, promptHoldRemainingMs, releasePromptHold, resumeParkRemainingMs, setForcedPastDialog, setMachineSent, setPendingRedrive, userRetriedAt } from "../pendingPromptHold";
import { SdkQuestionOpenError } from "../claudeSdk/backend";
import { SdkStartError } from "../claudeSdk/startFailure";
import { deliveryRecordUuid } from "../deliveryEchoLedger";
import { clientAcceptsBracketedPaste, deliverTextIntoPane, deliveryTimeoutMsFor, pasteAndSubmitText, prepareInjectedContent, stripComposerChrome, typedNewlineKey, PASTE_START, PASTE_END } from "../tmuxPaste";
import { blockAt, functionBlock } from "./sourceRegion";
import { receiptSettled, TmuxDeliveryExhaustedError, TmuxDeliveryJournal, TmuxDeliveryUncertainError, TmuxPaneHeldError } from "../tmuxDeliveryJournal";
import { DeliveryEchoLedger, echoCandidatesOf } from "../deliveryEchoLedger";
import { canonicalSlashCommand, stampDeliveryId, stampedFrameOpening, withoutDeliveryId } from "@codecast/shared/contracts";
import { parseTranscriptFor } from "../parser";
import { DELIVERY_FAILED_SUBTYPE, formatDeliveryFailedNotice, parseDeliveryFailedNotice } from "@codecast/shared/contracts/deliveryFailed";
import { labelToWriteIn, typedMenuReply, typedPollAnswer } from "../typedPollAnswer";
import { planMenuSteps } from "../planMenu";
import { answerInWriteInField, holdsForeignDraft, leaveWriteInField } from "../writeInField";
import { closeOwnCommandPanel, mayOpenPanel, paneDialogQuestion, rememberCommandPanel } from "../commandPanel";
import { redactSecrets } from "../redact";
import { stepTimer } from "../stepTimer";
import { setKnownValuesForTest } from "../knownValueRedaction";
import { CloudAgentHoldError, CloudAgentUnsentError } from "../cloudAgents/types";
import { SwapHeldError } from "../herdTake";
import { BlankStartHoldError, PromotionHoldError, RunLimitHoldError, TerminalHoldError, UndeliverableMessageError } from "../terminalHold";
import { ForeignWriterHoldError } from "../foreignSessionWriter";
import { BackendSwitchHoldError } from "../claudeSdk/switchBackend";
import { ghosttyPane } from "../ghostty";
import { orcaPane } from "../orca";
import { unreachableTerminalOf, UNREADABLE_SCREEN_HOLD_REASON } from "../../../shared/contracts/deliveryHold";
import { isAccountCopyDialog } from "../accountCopyResume.js";
import { CLAUDE_ONBOARDING_HOLD_REASON, isClaudeOnboardingScreen, noteOnboardingRelaunch, ONBOARDING_PANE_ERROR } from "../tmuxPaneState.js";
import { CLAUDE_COMPOSER_SCROLLED_ABOVE, CLAUDE_COMPOSER_SCROLLED_BELOW, CLAUDE_OVERPAINTED_RULE, CLAUDE_TURN_STATUS_LINE, CODEX_RESUMING_LINE, composerScrolledPastCaret, isClaudeRewindDialog } from "../tmuxPaneState.js"; import { dropGreySuggestion } from "../greySuggestion.js";
import * as interactivePrompt from "../interactivePrompt";
import { planSessionTeardown } from "../sessionProcessMatcher";
import { planHandoffTarget } from "../planHandoff";
import { waitForHandHost } from "../handHostGrace";
import { materializeFileTags } from "../../../shared/contracts/fileAttachment";
import { createHibernationHarness } from "./hibernationHarness";
import { awaitsRunTranscript } from "../triggerPane";



// The fixture lifts delivery code out of daemon.ts by name; the pane classifiers
// it calls live in tmuxPaneState.ts, so these files are read as one source.
export const source = ["../daemon.ts", "../tmuxPaneState.ts", "../agentLoginScreens.ts", "../pollMessage.ts"].map(file => fs.readFileSync(new URL(file, import.meta.url), "utf8")).join("\n");
export const scratch: string[] = [];
export function cleanupFixtures() { for (const dir of scratch.splice(0)) fs.rmSync(dir, { recursive: true, force: true }); clearPromptHolds(); setPendingRedrive(null); }
export const poll = JSON.stringify({ __cc_poll: true, keys: ["Enter"], display: "Deploy" });
export const session = (body: string) => `<session-message from="jxsrc01">\n${body}\n</session-message>`;
export const menu = "Ship the change?\n❯ 1. Deploy\n  2. Deny\nEnter to select · Esc to cancel";
export const cursorMenu = "Ship the change?\n❯ 1. Deploy\n  2. Deny";
export const confirmation = "Confirm deployment\nPress Enter to continue · Esc to cancel";
export const rule = "────────────────────────────────────────";
export const box = (text = "", busy = false, topRule = rule) => `${topRule}\n❯ ${text}\n${rule}\n${busy ? "esc to interrupt" : "? for shortcuts"}`;
export const fail = (name: string) => () => { throw new Error(`Unexpected effect: ${name}`); };

export let fixtureFactory: ((...args: any[]) => any) | undefined;

export function fixture(transport = "tmux", cached = true, sdk: unknown = null, withSyncRef = false) {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "codecast-prompt-guard-"));
  scratch.push(directory);
  const state = { menu: menu as string | null, composer: "", history: "", busy: false, topRule: undefined as string | undefined, captureFailure: false, captures: 0, ghosttyScriptable: true };
  const events: string[] = [];
  const bodies: string[] = [];
  const contextKept: Array<{ conversationId: string; kept: string; pressed: string[] }> = [];
  const commands: string[] = [];
  const captureSizes: number[] = [];
  const reaped: number[] = [];
  const killed: string[] = [];
  const hooks = { resume: fail("resume") as (...args: unknown[]) => unknown, capture: () => {}, input: (_event: string) => {}, loaded: () => {}, exec: async (_args: string[]) => {}, prepare: async (): Promise<unknown> => null, markWrite: undefined as undefined | ((id: string) => Promise<unknown>), live: undefined as undefined | (() => unknown), repair: fail("repair") as (...args: unknown[]) => unknown, retired: false, promote: async (_conversationId: string): Promise<void> => {}, refuse: (_use: string | undefined): boolean => false, settled: (_target: string, _skip: boolean) => {} };
  const timers: Array<{ fn: () => unknown; ms: number; cancelled: boolean }> = [];
  const clock = { now: 1_000_000, steps: 0 };
  const step = (ms = 0) => {
    if (++clock.steps > 2000) throw new Error("fixture step cap exceeded");
    clock.now += ms;
  };
  const recordTimer = (fn: () => unknown, ms: number) => {
    step();
    const timer = { fn, ms, cancelled: false };
    timers.push(timer);
    return timer;
  };
  const capture = () => {
    step();
    hooks.capture();
    state.captures++;
    if (state.captureFailure) throw new Error("fixture capture unavailable");
    return state.menu ?? `${state.history}\n${box(state.composer, state.busy, state.topRule)}`;
  };
  const input = (event: string, text?: string) => {
    events.push(event);
    if (event === "paste") state.composer += text ?? "";
    if (event === "Enter") {
      if (state.menu) state.menu = null;
      else if (state.composer) {
        bodies.push(state.composer);
        state.history += `\n${state.composer}`;
        state.composer = "";
        state.busy = true;
      }
    }
    // A number key on a numbered menu submits that row, as Claude Code's does.
    if (/^\d$/.test(event) && state.menu) state.menu = null;
    if (["C-k", "C-u"].includes(event)) state.composer = "";
    hooks.input(event);
  };
  const buffers = new Map<string, string>();
  const tmuxExec = async (args: string[]) => {
    await hooks.exec(args);
    if (args[0] === "capture-pane") {
      const size = Math.abs(Number(args[args.indexOf("-S") + 1]));
      captureSizes.push(size);
      return { stdout: capture().split("\n").slice(-size).join("\n"), stderr: "" };
    }
    if (args[0] === "load-buffer") { buffers.set(args[2], fs.readFileSync(args[3], "utf8")); hooks.loaded(); }
    else if (args[0] === "paste-buffer") input("paste", buffers.get(args[args.indexOf("-b") + 1]));
    else if (args[0] === "delete-buffer") buffers.delete(args[2]);
    else if (args[0] === "send-keys") input(args.includes("-l") ? "paste" : args.at(-1)!, args.includes("-l") ? args.at(-1) : undefined);
    else if (args[0] !== "has-session") throw new Error(`Unexpected tmux command ${args.join(" ")}`);
    return { stdout: "", stderr: "" };
  };
  const unquote = (value: string) => value.replace(/'\\''/g, "'");
  const execAsync = async (command: string) => {
    commands.push(command);
    if (command.startsWith("kitty @ get-text") || command.startsWith("wezterm cli get-text")) return { stdout: capture() };
    if (command === "kitty @ ls") return { stdout: JSON.stringify([{ tabs: [{ windows: [{ id: 7, pid: 42 }] }] }]) };
    if (command.startsWith("ps -o tty=")) return { stdout: "ttys-test" };
    if (command === "wezterm cli list --format json") return { stdout: JSON.stringify([{ tty_name: "/dev/ttys-test", pane_id: 7 }]) };
    if (command.startsWith("kitty @ send-key")) input(command.endsWith(" enter") ? "Enter" : command.split(" ").at(-1)!);
    else if (command.startsWith("kitty @ send-text") && command.includes("--from-file")) {
      input("paste", fs.readFileSync(command.match(/--from-file '([^']+)'/)![1], "utf8"));
    } else if (command.startsWith("printf '%s' '")) {
      const value = unquote(command.slice("printf '%s' '".length, command.lastIndexOf("' | wezterm")));
      if (value === "\r") input("Enter");
      else input("paste", value);
    } else if (command.startsWith("osascript ")) {
      const invocation = command.match(/^osascript "([^"]+)" (.*)$/s)!;
      const script = fs.readFileSync(invocation[1], "utf8");
      if (!script.includes("set msgText to")) {
        expect(script).toMatch(/(?:write text|do script) "Enter"/);
        input("poll-script");
        return { stdout: "ok" };
      }
      const match = invocation[2].match(/^'(.*)' '([^']+)'$/s)!;
      const value = unquote(match[1]);
      if (value === "\r") input("Enter");
      else {
        input("paste", value.replace(PASTE_START, "").replace(PASTE_END, ""));
        if (script.includes('tell s to write text ""') || script.includes("do script msgText in t")) input("Enter");
      }
    } else throw new Error(`Unexpected terminal command: ${command}`);
    return { stdout: "ok" };
  };
  const prompt = { timestamp: 1, options: [{ label: "Deploy" }, { label: "Deny" }], isConfirmation: false };
  const pendingInteractivePrompts = new Map<string, typeof prompt>([["sid", prompt]]);
  const lastEmittedSyntheticPrompt = new Map([["sid", "card-1"]]);
  const closed: unknown[][] = [];
  let journal: TmuxDeliveryJournal | undefined;
  let echoes: DeliveryEchoLedger | undefined;
  const messages = new Map<string, any>();
  const claims: string[] = [];
  const statuses: Array<{ messageId: string; status: string }> = [];
  const holds: Array<{ id: string; holdReason?: string; holdScreen?: string }> = [];
  const injectedMessageTs = new Map<string, { ts: number; conversationId: string; confirmed: boolean; pasted: boolean }>();
  const injectedMarkWrites = new Map<string, Promise<unknown>>();
  const launchPromptCarries = new Map<string, { conversationId: string; tmuxSession: string; projectPath: string; sessionId: string; transcript: string; startedAt: number }>();
  const syncService = {
    getConversationOwnerInfo: async () => null,
    claimPendingMessageForDelivery: async (id: string, _conversationId?: string, use?: string) => {
      claims.push(`${use ?? "claim"}:${id}`);
      return hooks.refuse(use) ? null : messages.get(id) ?? { _id: id, conversation_id: "conv" };
    },
    updateMessageStatus: async (args: any) => { statuses.push(args); },
    updateSessionAgentStatus: async () => {},
    retryMessage: async (id: string, opts?: { holdReason?: string; holdScreen?: string }) => {
      events.push(opts?.holdReason ? `hold:${id}` : `retry:${id}`);
      if (opts?.holdReason) holds.push({ id, ...opts });
    },
    setSessionError: async () => {},
    cancelPendingMessage: fail("cancel pending"),
    addMessage: fail("system row"),
  };
  const deps = {
    ...interactivePrompt,
    fs, os, path, randomUUID, CONFIG_DIR: directory, EXEC_TIMEOUT_MS: 1000,
    isMachineDeliveredMessage, AGENT_CLIENTS, localAgentClient, authorizesTeardown, PendingDeliveryHeldError, createDeliveryAdmission, deadStartedPaneShell,
    LaunchPromptCarriedError, transcriptHasUserPrompt, launchPromptCarries,
    labelToWriteIn, holdConversationForPrompt, promptHoldRemainingMs, releasePromptHold, noteResumeFailure, resumeFailureCause, knownResumeFailure, resumeParkRemainingMs, clearResumeFailures, explainParkedRow, typedPollAnswer, typedMenuReply, planMenuSteps, tellContextKept: async (_sync: unknown, conversationId: string, kept: string) => { contextKept.push({ conversationId, kept, pressed: [...events] }); }, isForcedPastDialog, isLateResend, setForcedPastDialog, userRetriedAt,
    answerInWriteInField, holdsForeignDraft, leaveWriteInField,
    closeOwnCommandPanel, mayOpenPanel, paneDialogQuestion, rememberCommandPanel, settleCopyDialog: async (target: string, skip: boolean) => hooks.settled(target, skip),
    clientAcceptsBracketedPaste, deliverTextIntoPane, deliveryTimeoutMsFor, pasteAndSubmitText, prepareInjectedContent, stripComposerChrome, typedNewlineKey, PASTE_START, PASTE_END,
    tmuxExec, execAsync, redactSecrets, stepTimer,
    // The delivery catch also holds a cloud agent's message; a hold re-drives the scan.
    // No cloud agent owns this fixture's conversation, so every one goes to the pane.
    CloudAgentHoldError, CloudAgentUnsentError, SwapHeldError, TerminalHoldError, RunLimitHoldError, ForeignWriterHoldError, BackendSwitchHoldError, BlankStartHoldError, PromotionHoldError, UndeliverableMessageError, backendSwitchHeld: () => false, pollPendingNow: () => {},
    cloudAgents: { deliver: async () => null, forConversation: () => undefined, interrupt: async () => null },
    // A recovery continue restarts a pane that holds its own credential first;
    // this fixture's machine has no fleet store, so no pane is restarted.
    isRecoveryContinueClientId, fleetStoreReady: () => false,
    // Nor is any of its sessions a claude.ai cloud session: the watcher is off.
    claudeCloudRef: null, isClaudeAutoContinueLine, isUsageLimitDialog,
    _execFileAsync: async (binary: string, args: string[]) => {
      expect(binary).toBe("osascript");
      expect(args[0]).toBe("-e");
      expect(args[1]).toContain("return contents of");
      expect(args[1]).not.toContain("write text");
      expect(args[2]).toBe("/dev/ttys-test");
      return { stdout: capture() };
    },
    ensureTmuxPaneWide: async () => {}, glyphlessPromptPattern: () => null,
    classifyGlyphlessClientPaneState: fail("glyphless classification"), paneHasNoAgent: async () => false,
    acceptTrustPrompt: fail("trust input"), answerResumeCwdPicker: fail("cwd input"), DEAD_PANE_ERROR: "dead",
    CLAUDE_OVERPAINTED_RULE, composerScrolledPastCaret, dropGreySuggestion,
    // An agent is alive in the pane and it is not a headless run: the unknown-screen path's two questions.
    panePresenceVerdict: async () => "live", holdForHeadlessRun: async () => {},
    CLAUDE_TURN_STATUS_LINE, CODEX_RESUMING_LINE,
    CLAUDE_COMPOSER_SCROLLED_ABOVE,
    CLAUDE_COMPOSER_SCROLLED_BELOW,
    log: () => {}, logDelivery: () => {}, logConvexFailure: fail("convex failure"),
    // Free variables of the lifted delivery path. The real helper where it is
    // importable; for the two that live in daemon.ts, the answer this fixture's
    // world gives: no transcript is on disk, and these panes are not Grok.
    deliveryStep: async <T>(_messageId: string, _step: string, run: () => Promise<T>): Promise<T> => run(),
    // Background priority is a no-op here: the fixture has no processes to lift.
    holdForDelivery: async () => {},
    awaitRecentSessionFile: async () => null,
    isGrokTrustDialog: () => false, isClaudeRewindDialog,
    tmuxTargetLocks: new Map(), TMUX_LOCK_WAIT_MS: 60000, hibernationInFlight: new Map(),
    Date: class extends Date {
      static now() { step(); return clock.now; }
    },
    recordTimer,
    setTimeout: (fn: () => unknown, ms: number) => {
      if (ms > 1000) return recordTimer(fn, ms);
      step(ms);
      const timer = { fn, ms, cancelled: false };
      queueMicrotask(() => { if (!timer.cancelled) fn(); });
      return timer;
    },
    clearTimeout: (timer: { cancelled: boolean }) => { timer.cancelled = true; },
    pendingInteractivePrompts, lastEmittedSyntheticPrompt,
    closeSyntheticPrompt: async (...args: unknown[]) => { closed.push(args); lastEmittedSyntheticPrompt.delete("sid"); },
    touchHostActivity: () => {}, pendingAgentSwitches: new Set(), planHandoffChildren: new Map(), planHandoffTarget, swapHeld: () => false, awaitsRunTranscript,
    ownedByAnotherDevice: () => false, isRemoteDevice: () => false, codexAppServerInstance: undefined, readyCodexAppServer: async () => null,
    buildReverseConversationCache: () => cached ? { conv: "sid" } : {}, findSessionFile: () => ({ agentType: "claude" }),
    startedSessionTmux: new Map([["conv", { tmuxSession: "target", agentType: "claude", startedAt: clock.now }]]),
    deleteStartedSession: fail("delete started session"), readConversationCache: fail("recreation fallback"),
    hasTmux: () => true, resumeFatalReasons: new Map(), resumeSessionCache: new Map(), resumedAs: (id: string) => id,
    resumeShortId: (id: string) => id, resumeTmuxName: () => "target", syncServiceRef: withSyncRef ? syncService : undefined, pendingMessageFinished: async () => false,
    readConfig: fail("full resume fallback"), isTmuxAgentAlive: async () => true,
    classifyClaudeResumeFatalReason: fail("fatal classification"),
    resolveLiveTmuxTarget: async () => hooks.live ? hooks.live() : transport === "tmux"
      ? { tmuxTarget: "target:0.0", source: "started" }
      : { tmuxTarget: null, proc: { pid: 4242, tty: "ttys-test", termProgram: transport } },
    markInjectedBestEffort: (_sync: unknown, id: string) => {
      const write = hooks.markWrite?.(id); if (write) injectedMarkWrites.set(id, write);
      statuses.push({ messageId: id, status: "injected" });
      injectedMessageTs.set(id, { ts: clock.now, conversationId: "conv", confirmed: false, pasted: false });
    },
    killTmuxSessionAndTree: async (name: string) => { killed.push(name); },
    // herdr's API answers, but no pane holds the agent's tty: the injector's
    // real failure when it cannot find the pane a person resumed the session in.
    findHerdrPaneForTty: async () => null, herdrRequest: fail("herdr request"),
    // Ghostty's AppleScript dictionary: paste, named keys and the screen dump.
    // Unscriptable stands for a Ghostty before 1.3, scripting turned off, or no Automation grant.
    ghosttyPane: (tty: string, bracketed: boolean, log: (line: string) => void) => ghosttyPane(tty, bracketed, log, {
      probe: async () => state.ghosttyScriptable ? { state: "ok" } : { state: "unscriptable", detail: "Not authorized to send Apple events to Ghostty. (-1743)" },
      inputText: async (_tty: string, text: string) => { input("paste", text); },
      sendKeys: async (_tty: string, keys: string[]) => { for (const key of keys) input(["\r", "Return"].includes(key) ? "Enter" : key); },
      readScreen: async () => capture(),
    }),
    // Orca's CLI: one live terminal for the agent's pane; `send --text` writes raw bytes.
    orcaPaneKeyOf: () => "tab-1:leaf-2",
    orcaPane: (paneKey: string | undefined, bracketed: boolean, log: (line: string) => void) => orcaPane(paneKey, bracketed, log, {
      cli: () => "/Applications/Orca.app/Contents/Resources/bin/orca",
      run: async (_cli: string, args: string[]) => {
        if (args[1] === "list") return JSON.stringify({ ok: true, result: { terminals: [{ handle: "term_t", tabId: "tab-1", leafId: "leaf-2", writable: true }] } });
        if (args[1] === "read") return JSON.stringify({ ok: true, result: { terminal: { latestCursor: "100", tail: args.includes("--cursor") ? capture().split("\n") : [] } } });
        const text = args[args.indexOf("--text") + 1];
        if (text === "\r") input("Enter");
        else if (text.startsWith("\x1b[200~")) input("paste", text.slice(6, -6));
        else if (/^[0-9]$/.test(text)) input(text);
        else input("paste", text);
        return JSON.stringify({ ok: true, result: {} });
      },
    }),
    hasOpenBackgroundWork: () => false, subagentActiveAgoMs: () => Infinity, runningTriggerRuns: new Set<string>(),
    planSessionTeardown, acquireSessionProcessOwnership: async () => "owned",
    reapPidTree: async (pid: number) => { reaped.push(pid); return 1; }, sessionProcessCache: new Map(),
    workflowAgentTranscriptPathFor: async () => null, isSessionCircuitOpen: () => false,
    // No session here is a subagent transcript (subagentPromotion.ts).
    holdForInProcessSubagent: (file: unknown, conversationId: string) => hooks.promote(conversationId),
    // No session here last ran by hand in another terminal (handHostGrace.ts).
    waitForHandHost, deadClaims: new Map(), registryRegistrationFor: () => null, MACHINE_BOOTED_AT: 0,
    resetSessionDeliveryFailures: () => {}, recordSessionDeliveryFailure: () => {}, unresumableConversations: new Set<string>(), materializedSessions: new Set(), postDeliveryHealthCheck: async () => {},
    autoResumeSession: (...args: unknown[]) => hooks.resume(...args), repairAndResumeSession: (...args: unknown[]) => hooks.repair(...args), conversationForbidsResurrection: async () => hooks.retired, RetiredConversationHoldError, materializeSession: fail("materialize"),
    claudeProfileLaunchFor: async () => null, resolveClaudeProfile: async () => null,
    // The delivery path's resume-then-repair step (daemon.ts resumeOrRepair), minus its transfer-cancel bookkeeping.
    resumeOrRepair: async (_session: string, resume: () => Promise<boolean>, repair: () => Promise<boolean>) =>
      (await resume()) ? "resumed" : (await repair()) ? "repaired" : null,
    restoreSuspendedAgent: async () => false, refuseLateAnswer: async (_target: string, _poll: unknown, _agent: unknown, _delivery: unknown, screen: unknown) => screen,
    prepareTmuxDelivery: async () => hooks.prepare(), receiptSettled, echoCandidatesOf, TmuxDeliveryUncertainError, TmuxPaneHeldError, TmuxDeliveryExhaustedError,
    DELIVERY_FAILED_SUBTYPE, formatDeliveryFailedNotice, ownLines: (service: unknown) => service,
    // No message here carries a web-attached file tag, so nothing is fetched.
    materializeFileTags, downloadAttachedFile: fail("downloadAttachedFile"),
    // The receipt journal the inject path opens when a delivery identity rides
    // along: a private one per fixture, so no test reads the machine's.
    tmuxDeliveryJournal: () => (journal ??= new TmuxDeliveryJournal(path.join(directory, "delivery.sqlite"))),
    deliveryEchoLedger: () => (echoes ??= new DeliveryEchoLedger(path.join(directory, "echoes.sqlite"))),
    stampDeliveryId, stampedFrameOpening, withoutDeliveryId, canonicalSlashCommand,
    parseTranscriptFor,
    selfHealIfTimersStalled: () => {}, assertLegacyDeliveryEnvelope: () => {},
    messagesInFlight: new Map(), conversationDeliveryActive: new Set(), injectedMessageTs, consumeUserRetryDedup,
    IN_FLIGHT_HARD_TTL_MS: 10000, compactionRedeliveryBypass: new Set(), injectionDedupWindowMs: () => 10000,
    messageRetryTimers: new Map(), injectedMarkWrites, syncService, conversationCache: cached ? { sid: "conv" } : {}, titleCache: {},
    sendAgentStatus: () => {}, awaitDeliveryEcho: () => {}, recentSessionInjections: new Map(), resetReconnectDelay: () => {},
    checkForInteractivePrompt: async () => {},
    claudeSdkBackend: sdk, SdkQuestionOpenError, SdkStartError, isMachineSent, setMachineSent, deliveryRecordUuid, ensureManagedSessionHeartbeat: () => {}, isAccountCopyDialog,
    UNREADABLE_SCREEN_HOLD_REASON, deviceLabel: () => "test-box", CLAUDE_ONBOARDING_HOLD_REASON, isClaudeOnboardingScreen, noteOnboardingRelaunch, ONBOARDING_PANE_ERROR, markClaudeOnboarded: async () => [],
  };
  if (!fixtureFactory) {
    const names = [
      "parsePollMessage", "pollDeclineText", "pollMenuSteps", "selectDialogOption", "extractTmuxLiveRegion", "newestPaintedFrame", "isClaudeTrustRow", "isCodexTrustDialog", "isCodexUpdateDialog", "codexHoldsMessageForStartup", "isCursorLoginScreen", "isCodexLoginScreen", "isGrokLoginScreen", "isAntigravityLoginScreen", "agentAtLoginScreen", "isAgentLoginScreen", "signedOutError", "composerReadHeight", "isClaudeBypassWarning",
      "classifyTmuxLiveState", "backgroundAgentPanelOnPane", "claudeTurnRunningOnPane", "livenessFromTmuxState", "isResumeCwdPicker", "turnStartedAtFor", "paneTextAfterLastMatch",
      "isDeliveryVerdict", "assertPromptAbsent", "inputGuard", "captureTmuxLiveState", "autoContinueArmedOnPane", "ensureTmuxReady", "withTmuxLock", "drainTmuxComposer", "tmuxComposerText", "tmuxComposerDraft",
      "tmuxWatchablePrefix", "promptIsOwnText", "holdScreen", "surfaceHeldDialog", "tmuxComposerPayloadMatcher", "tmuxComposerHoldsPayload", "composerShowsOnlyPayloadTail", "matchAtFullWindowSize", "awaitTmuxComposerPayload", "normalizePromptText",
      "captureTmuxComposerPane", "stripAnsi", "stripTmuxFaintText", "lineEndingAt", "skipSuggestionMenu", "composerTextStart", "tmuxComposerRegion", "tmuxPromptStillHasInput", "tmuxPromptShowsPastePlaceholder", "pasteChipLines", "pasteChipContradicts",
      "tmuxPaneShowsBlockingPrompt", "takeTmuxSubmitVerdict", "recordTmuxSubmitVerdict", "verifyTmuxSubmitAfterPaste", "runTmuxSubmitVerify",
      "deliverIntoPane", "paneInteractiveQuestion", "paneInteractivePrompt", "transcriptEchoes", "tmuxFieldIo", "holdOnWriteInDraft", "leaveTmuxWriteIn", "injectViaTmux", "injectViaTmuxInner",
      "planHighlightStep", "selectRowHasLabel", "highlightFailureCount", "trustHighlightHold", "selectHighlightedOption", "isClaudeIdleResumeDialog", "isIdleResumeOptionRow",
      "buildAppleScript", "captureAppleScriptPane", "injectViaAppleScript", "writeTerminalInjectionScript",
      "findKittyWindowId", "mapKeyForKitty", "kittySendText", "writeKittyInjectionPayload", "injectViaKitty",
      "findWezTermPaneId", "weztermSendText", "weztermSendKeys", "injectViaWezTerm", "injectViaGhostty", "herdrKey", "injectViaHerdr", "noteUnreachableAgent", "noteUnresolvablePane", "paneRebuildHold", "clearUnresolvablePane", "injectThroughPane", "normalizeTty", "getTerminalLabel", "terminalLacksInjector", "injectViaTerminal",
      "deliverMessage", "deliverMessageIntoSession", "settleStartedPaneFailure", "launchPromptCarried", "settleLaunchPrompt", "injectedMarkSettled", "rependAfterAttempt",
      "autoResumeSessionInner", "probeStartedPane", "classifyStartedPane", "paneContentAfterLaunchEcho", "heldFatal",
    ];
    const constants = [
      "RESUME_CWD_PICKER_RE", "COMPOSER_RULE", "HOLD_SCREEN_ROWS", "MID_TURN_COMMAND_HOLD_REASON", "TURN_SPINNER_OR_INTERRUPT", "DRAIN_MAX_CYCLES", "TMUX_WINDOW_WIDTH", "TMUX_WINDOW_HEIGHT", "TMUX_SIZE_ARGS", "INJECTABLE_TERMINALS", "DELIVERY_TIMEOUT_MS", "IN_FLIGHT_GRACE_MS", "TRUST_PROMPT_RE",
      "PANE_TITLE_WORKING", "PANE_REBUILD_THRESHOLD", "PANE_REBUILD_WINDOW_MS", "PANE_REBUILD_MIN_GAP_MS", "unresolvablePanes", "PANE_REBUILD_CAP", "paneRebuilds", "UNRESOLVABLE_PANE_ERRORS", "highlightFailures", "highlightPane", "HIGHLIGHT_HOLD_AFTER_FAILURES", "HIGHLIGHT_HOLD_REASON", "SUBMIT_VERDICT_TTL_MS", "submitVerdicts", "INJECTED_MARK_SETTLE_CAP_MS",
      "ANSI_ESCAPE_RE", "MACHINE_WAKE_IDLE_RESUME_CHOICE", "LAUNCH_PROMPT_CARRY_MS", "LAUNCH_PROMPT_SETTLE_MS", "LAUNCH_SCRIPTS_DIRNAME", "STARTED_FATAL_CONFIRM_MS", "fatalPaneSince",
    ].map(name => {
      const line = source.split("\n").find(l => new RegExp(`^(?:export )?\\s*const ${name} =`).test(l));
      if (!line) throw new Error(`Missing constant ${name}`);
      return line.replace("export ", "");
    });
    const resume = functionBlock(source, "autoResumeSessionInner").text;
    const readiness = blockAt(resume, resume.indexOf("    while (Date.now() - startTime < maxPollMs)")).text;
    const warnings = blockAt(resume, resume.indexOf("    if (ready || !content)")).text;
    const fastProbe = blockAt(resume, resume.indexOf("  if (agentTypeHint)")).text;
    const resumeFatalStart = resume.indexOf("const fatalErrors = [");
    const resumeFatalErrors = resume.slice(resumeFatalStart, resume.indexOf("];", resumeFatalStart) + 2);
    const resumeScope = 'const sessionId = "sid", requestedId = "sid", shortId = "sid", agentType = "claude", tmuxSession = "target", promptPattern = /[❯›]/, opts = undefined;';
    const catches = [fastProbe, readiness, warnings, resume].map((region, i) => {
      const handler = region.slice(region.lastIndexOf("catch (err) {"), region.lastIndexOf("\n"));
      return `async function propagation${i}(error) { ${resumeScope} try { throw error; } ${handler} return "fallback"; }`;
    });
    const fatalStart = source.indexOf("const STARTED_PANE_FATAL_ERRORS =");
    // Multi-line array constants: the one-line reader above cannot take these.
    const arrayConst = (name: string): string => {
      const start = source.indexOf(`const ${name} =`);
      if (start < 0) throw new Error(`Missing constant ${name}`);
      return source.slice(start, source.indexOf("];", start) + 2);
    };
    const code = [
      blockAt(source, source.indexOf("class InputBlockedError")).text,
      blockAt(source, source.indexOf("class UnreadableScreenError")).text,
      blockAt(source, source.indexOf("const WEZTERM_KEY_SEQUENCES:")).text.replace(/},?$/, "};"),
      source.slice(fatalStart, source.indexOf("];", fatalStart) + 2),
      arrayConst("CODEX_PERMISSION_PATTERNS"),
      ...constants,
      ...names.map(name => functionBlock(source, name).text),
      `const scheduleMessageRetry = ((setTimeout) => { ${functionBlock(source, "scheduleMessageRetry").text}; return scheduleMessageRetry; })(recordTimer);`,
      ...catches,
      `async function resumeReadiness(content) { ${resumeScope} ${resumeFatalErrors} const startTime = Date.now(), maxPollMs = 100; let ready = false; ${readiness} return ready; }`,
      `async function resumeWarnings(content) { ${resumeScope} const ready = true; ${warnings} }`,
      blockAt(source, source.indexOf("  const handlePendingMessageBatch = async")).text,
      "const handlePendingMessagesUpdate = handlePendingMessageBatch;",
    ].join("\n").replace(/^export /gm, "");
    fixtureFactory = new Function(...Object.keys(deps), new Bun.Transpiler({ loader: "ts" }).transformSync(code) +
      "; return { deliverMessage, injectViaTmux, injectViaTerminal, handlePendingMessagesUpdate, scheduleMessageRetry, parsePollMessage, parseInteractivePrompt, buildAppleScript, inputGuard, assertPromptAbsent, InputBlockedError, autoResumeSessionInner, probeStartedPane, resumeReadiness, resumeWarnings, propagation: [propagation0, propagation1, propagation2, propagation3], MID_TURN_COMMAND_HOLD_REASON };") as (...args: any[]) => any;
  }
  const api = fixtureFactory(...Object.values(deps));
  return {
    ...api, claims, reaped, killed, state, events, bodies, contextKept, holds, commands, captureSizes, hooks, timers, clock, prompt, launchPromptCarries, directory, pendingInteractivePrompts, lastEmittedSyntheticPrompt, closed, statuses, deps,
    deliver: (body: string, id = "update") => api.deliverMessage("conv", body, deps.conversationCache, syncService, id, {}),
    scan: async (rows: Array<{ _id: string; content: string; delivery_force?: boolean; delivery_disposition_reason?: string; human?: boolean }>) => {
      for (const row of rows) messages.set(row._id, { ...row, conversation_id: "conv" });
      await api.handlePendingMessagesUpdate([...messages.values()].filter(row => rows.some(r => r._id === row._id)));
    },
  };
}
