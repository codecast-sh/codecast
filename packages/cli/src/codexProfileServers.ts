// One Codex app-server process per profile home, beside the machine's own.
//
// Codex keeps its login, config and threads in CODEX_HOME, so a session under a
// profile runs in a server started with that profile's home, and its thread
// can only be resumed by a server of the same home. A conversation that has a
// profile never reaches the machine's own server: a profile that cannot be
// resolved or started is an error, not a fallback.

import * as path from "path";
import type { CodexAppServer } from "./codexAppServer.js";
import { CodexProfileUnavailableError, type ResolvedCodexProfile } from "./codexProfileLaunch.js";

const START_TIMEOUT_MS = 20_000;

/** The profile's server could not be brought up. The message names the id only. */
export class CodexProfileServerError extends CodexProfileUnavailableError {
  constructor(profileId: string) {
    super(profileId);
    this.message = `Codex profile "${profileId}" could not be started on this machine. Check that codex runs under it, then try again.`;
    this.name = "CodexProfileServerError";
  }
}

export class CodexProfileServers {
  private entries = new Map<string, { home: string; server: CodexAppServer }>();
  private bound = new Map<string, string>();

  constructor(private readonly create: (profile: { id: string; home: string }) => CodexAppServer) {}

  /** The profile's running server, started now if there is none. A server made
   *  for another home (the profile's account moved between the machine's login
   *  and its own snapshot) is replaced. Null when it does not come up. */
  async ensure(profile: Pick<ResolvedCodexProfile, "id" | "home">): Promise<CodexAppServer | null> {
    let entry = this.entries.get(profile.id);
    if (entry && entry.home !== profile.home) {
      entry.server.stop();
      this.entries.delete(profile.id);
      entry = undefined;
    }
    if (!entry) {
      entry = { home: profile.home, server: this.create({ id: profile.id, home: profile.home }) };
      this.entries.set(profile.id, entry);
    }
    const { server } = entry;
    if (server.binaryMissing) return null;
    if (server.running) return server;
    server.start();
    return await new Promise<CodexAppServer | null>((resolve) => {
      const done = (value: CodexAppServer | null): void => {
        clearTimeout(timer);
        server.off("ready", onReady);
        server.off("binaryNotFound", onMissing);
        resolve(value);
      };
      const onReady = (): void => done(server);
      const onMissing = (): void => done(null);
      const timer = setTimeout(() => done(server.running ? server : null), START_TIMEOUT_MS);
      server.on("ready", onReady);
      server.on("binaryNotFound", onMissing);
      if (server.running) done(server);
    });
  }

  /** The conversation now runs under `profileId`, or under none (null). */
  bind(conversationId: string, profileId: string | null): void {
    if (profileId) this.bound.set(conversationId, profileId);
    else this.bound.delete(conversationId);
  }

  profileOf(conversationId: string): string | undefined {
    return this.bound.get(conversationId);
  }

  /** The server a profile conversation's live thread runs in. */
  serverOf(conversationId: string): CodexAppServer | undefined {
    const id = this.bound.get(conversationId);
    return id ? this.entries.get(id)?.server : undefined;
  }

  all(): CodexAppServer[] {
    return [...this.entries.values()].map((entry) => entry.server);
  }

  stopAll(): void {
    for (const { server } of this.entries.values()) server.stop();
    this.entries.clear();
    this.bound.clear();
  }
}

/**
 * The server a conversation's next thread operation belongs to.
 * - `profile` given: the profile's server, or the machine's own when the profile is the
 *   account signed in there (null: a start that named none, so the machine's own).
 * - a conversation with a live thread: the server that thread runs in.
 * - otherwise the conversation's profile is read now (the server row, else what this
 *   machine last heard), because this is where a process would be started.
 * Throws when a profile cannot be resolved or started: the machine's own login
 * is never a substitute. Null when the machine's own server is not up.
 */
export async function selectCodexServer(deps: {
  pool: CodexProfileServers;
  main: () => CodexAppServer | null;
  /** The CODEX_HOME the machine's own server runs in. A profile that is the
   *  machine's signed-in account lives there and shares that server. */
  mainHome: string;
  /** The conversation has a live thread, in whichever server. */
  live: (conversationId: string) => boolean;
  resolve: (conversationId: string) => Promise<ResolvedCodexProfile | null>;
}, conversationId: string | undefined, profile?: ResolvedCodexProfile | null): Promise<CodexAppServer | null> {
  const { pool } = deps;
  const startUnder = async (resolved: ResolvedCodexProfile): Promise<CodexAppServer> => {
    if (path.resolve(resolved.home) === path.resolve(deps.mainHome)) {
      const own = deps.main();
      if (!own) throw new CodexProfileServerError(resolved.id);
      if (conversationId) pool.bind(conversationId, null);
      return own;
    }
    const server = await pool.ensure(resolved);
    if (!server) throw new CodexProfileServerError(resolved.id);
    if (conversationId) pool.bind(conversationId, resolved.id);
    return server;
  };
  if (profile !== undefined) {
    if (profile) return await startUnder(profile);
    if (conversationId) pool.bind(conversationId, null);
    return deps.main();
  }
  if (!conversationId) return deps.main();
  if (deps.live(conversationId)) return pool.serverOf(conversationId) ?? deps.main();
  const resolved = await deps.resolve(conversationId);
  if (resolved) return await startUnder(resolved);
  pool.bind(conversationId, null);
  return deps.main();
}

// What a server emits about its threads. The daemon handles these on its own
// server's emitter, so a profile server's are forwarded there and every
// handler serves both. ready, exited, closed, error and binaryNotFound are
// about the process itself and stay with the server that emitted them.
const THREAD_EVENTS = [
  "approvalRequested", "commandOutputDelta", "fileChangeDelta", "itemCompleted", "itemStarted", "messageDelta",
  "policyConfirmed", "policyInvalidated", "statusChanged", "threadNameUpdated", "threadStarted", "turnCompleted", "turnStarted",
] as const;

export function forwardCodexEvents(from: CodexAppServer, to: CodexAppServer): void {
  for (const event of THREAD_EVENTS) from.on(event, (...args: unknown[]) => { to.emit(event, ...args); });
}
