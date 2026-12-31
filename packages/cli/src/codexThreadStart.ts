// Starting a Codex thread in an app-server and binding it to a conversation: the one path of a `start_session`
// and of a trigger's run under a Codex profile. The daemon passes its own pieces in (the server selection, the stable
// context build, the thread registry), so this module imports nothing of the daemon.
import { CODEX_EFFORT_LEVELS } from "@codecast/shared/contracts";
import type { ApprovalPolicy, CodexAppServer, SandboxMode } from "./codexAppServer.js";
import type { ResolvedCodexProfile } from "./codexProfileLaunch.js";
import type { NoMemoryGate } from "./noMemoryLaunch.js";
import { profileServerMessage } from "./codexProfileServers.js";

type Log = (line: string) => void;

export interface CodexThreadStartDeps {
  log: Log;
  /** The server a conversation's thread runs in (readyCodexAppServer): a profile's own, or null, never another login. */
  ready(conversationId: string | undefined, profile: ResolvedCodexProfile | null): Promise<Pick<CodexAppServer, "threadStart"> | null>;
  /** The stable context block for the thread, if the launch asks for one (buildCodexStableContext). `noMemory`: the block of a session without memory. */
  buildContext(cwd: string, conversationId: string | undefined, noMemory: boolean): Promise<{ text: string; data: unknown } | undefined>;
  /** startCodexThreadThenRecordStableContext. */
  startThenRecord<T>(startThread: () => Promise<T>, record?: () => void): Promise<T>;
  /** Records what was injected against the conversation. */
  recordContext(conversationId: string, data: unknown): void;
}

export interface CodexThreadStartArgs {
  conversationId?: string;
  profile: ResolvedCodexProfile | null;
  cwd: string;
  sandbox: SandboxMode;
  approvalPolicy: ApprovalPolicy;
  model?: string;
  effort?: string;
  /** What the launch does with the no-memory flag (gateNoMemory). A caller that was refused starts nothing. */
  memory: Pick<NoMemoryGate, "noMemory" | "config">;
}

/** `profileError` is the reason a conversation under a profile has no server (it never falls back to the machine's own);
 *  a plain failure carries none and leaves the caller to fall back as before. */
export type CodexThreadStart = { ok: true; threadId: string } | { ok: false; profileError?: string };

/** The ready server and its new thread. A failure to start the thread is logged here and answered as `ok: false`. */
export async function createCodexThread(deps: CodexThreadStartDeps, a: CodexThreadStartArgs): Promise<CodexThreadStart> {
  let profileFailure: string | undefined;
  const server = await deps.ready(a.conversationId, a.profile).catch((err) => {
    const reason = err instanceof Error ? err.message : String(err);
    if (a.profile) profileFailure = reason;
    else deps.log(`[codex-app-server] login refresh before session start failed: ${reason}`);
    return null;
  });
  if (a.profile && !server) return { ok: false, profileError: profileFailure ?? profileServerMessage(a.profile.id) };
  if (!server) return { ok: false };
  try {
    const built = await deps.buildContext(a.cwd, a.conversationId, a.memory.noMemory);
    const resp = await deps.startThenRecord(
      () => server.threadStart({
        cwd: a.cwd,
        sandbox: a.sandbox,
        approvalPolicy: a.approvalPolicy,
        ...(built ? { developerInstructions: built.text } : {}),
        ...(a.model ? { model: a.model } : {}),
        ...a.memory.config(a.effort && (CODEX_EFFORT_LEVELS as readonly string[]).includes(a.effort) ? { model_reasoning_effort: a.effort } : undefined),
      }),
      built && a.conversationId
        ? () => { deps.recordContext(a.conversationId!, built.data); }
        : undefined,
    );
    const threadId = resp.thread.id;
    deps.log(`[codex-app-server] pre-created thread ${threadId.slice(0, 8)} (approvalPolicy=${a.approvalPolicy})`);
    return { ok: true, threadId };
  } catch (err) {
    deps.log(`[codex-app-server] thread pre-create failed, falling back: ${err instanceof Error ? err.message : String(err)}`);
    return { ok: false };
  }
}

export interface CodexThreadBindDeps {
  log: Log;
  register(conversationId: string, threadId: string, opts: { cwd?: string; approvalPolicy: ApprovalPolicy; sandbox: SandboxMode; persist: true }): void;
  sync?: {
    claimSession(conversationId: string): Promise<unknown>;
    markSessionActive(conversationId: string): Promise<unknown>;
    registerManagedSession(sessionId: string, pid: number, ...rest: [undefined, string]): Promise<unknown>;
    updateSessionAgentStatus(conversationId: string, status: "connected"): Promise<unknown>;
  };
  heartbeat(sessionId: string): void;
  onFailure(err: unknown): void;
}

/** Registers the thread as the conversation's backend, claims the session for this device, and starts its heartbeat.
 *  `managedSessionId` is the id the session is known by (none for a start that is not managed). */
export function bindCodexThread(
  deps: CodexThreadBindDeps,
  a: { conversationId: string; threadId: string; cwd?: string; approvalPolicy: ApprovalPolicy; sandbox: SandboxMode; managedSessionId?: string },
): void {
  deps.register(a.conversationId, a.threadId, { cwd: a.cwd, approvalPolicy: a.approvalPolicy, sandbox: a.sandbox, persist: true });
  // This device now owns and runs the session: claim it and clear any stale "clone it first" error a different device may have left.
  deps.sync?.claimSession(a.conversationId).catch(deps.onFailure);
  if (a.managedSessionId && deps.sync) {
    deps.sync.markSessionActive(a.conversationId).catch(deps.onFailure);
    deps.sync.registerManagedSession(a.managedSessionId, process.pid, undefined, a.conversationId).catch(deps.onFailure);
    deps.sync.updateSessionAgentStatus(a.conversationId, "connected").catch(deps.onFailure);
    deps.heartbeat(a.managedSessionId);
  }
  deps.log(`[codex-app-server] registered conv=${a.conversationId.slice(0, 12)} -> thread=${a.threadId.slice(0, 8)}`);
}
