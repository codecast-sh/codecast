// A fake daemon side for a trigger's Codex run (codexTriggerRun): the profile's server, the thread events and the
// shared thread start, with every step written to one ordered log, so a test can say what came before what.
import { EventEmitter } from "node:events";
import type { CodexRunHost } from "../codexTriggerRun.js";
import type { CodexTurnEnd } from "../codexTurnRecovery.js";

export interface FakeCodexRunHost {
  host: CodexRunHost;
  /** Every step in the order it happened: `threadStart`, `ready conv`, `interrupt thread turn` and so on. */
  steps: string[];
  /** What `threadStart` was asked. */
  starts: unknown[];
  events: EventEmitter;
  /** The conversations this daemon holds a live thread for. */
  liveConversations: Set<string>;
  /** The conversations whose thread this daemon has saved, live or not (a thread a restart left for its recovery). */
  savedConversations: Set<string>;
  /** What the daemon's recovery found of a conversation's turn when it resumed the thread. */
  recoveredEnds: Map<string, CodexTurnEnd>;
  /** Ends the daemon's recovery of a conversation's turn. */
  settle(conversationId: string): Promise<void>;
  /** The daemon is shutting down. */
  shuttingDown: boolean;
  /** What the thread's server says its last turn is (null: it cannot say). */
  last: { status: string; message?: string } | null;
  /** Fails the thread start, or the profile's server. */
  fail: { thread?: string; ready?: string; noServer?: boolean; /** The daemon's recovery does not bring a saved thread back (its resume is refused). */ staysSaved?: boolean };
  /** The turn events the thread of the run sends. */
  turnStarted(threadId: string, turnId: string): void;
  turnCompleted(threadId: string, turnId: string, status: string, message?: string): void;
}

export function fakeCodexRunHost(over: { threadId?: string } = {}): FakeCodexRunHost {
  const steps: string[] = [];
  const starts: unknown[] = [];
  const events = new EventEmitter();
  const liveConversations = new Set<string>();
  const savedConversations = new Set<string>();
  const recoveredEnds: FakeCodexRunHost["recoveredEnds"] = new Map();
  const fail: FakeCodexRunHost["fail"] = {};
  const state = { last: null as FakeCodexRunHost["last"], shuttingDown: false };
  const threadId = over.threadId ?? "thread-run-1";
  const server = {
    threadStart: async (params: unknown) => {
      steps.push("threadStart");
      starts.push(structuredClone(params));
      if (fail.thread) throw new Error(fail.thread);
      return { thread: { id: threadId } } as never;
    },
    turnInterrupt: async (thread: string, turn: string) => { steps.push(`interrupt ${thread} ${turn}`); },
  };
  const host: CodexRunHost = {
    log: (line) => { steps.push(`log ${line}`); },
    thread: {
      log: () => {},
      ready: async (conversationId) => {
        if (fail.ready) throw new Error(fail.ready);
        if (fail.noServer) return null;
        steps.push(`thread-ready ${conversationId ?? "none"}`);
        return server as never;
      },
      buildContext: async () => undefined,
      startThenRecord: async (start, record) => { const r = await start(); record?.(); return r; },
      recordContext: () => {},
    },
    bind: {
      log: () => {},
      register: (conversationId, thread) => { steps.push(`register ${conversationId} ${thread}`); liveConversations.add(conversationId); },
      sync: undefined,
      heartbeat: () => {},
      onFailure: () => {},
    },
    ready: async (conversationId) => {
      if (fail.noServer) return null;
      steps.push(`ready ${conversationId ?? "none"}`);
      if (conversationId && savedConversations.has(conversationId) && !fail.staysSaved) liveConversations.add(conversationId); // the daemon waits for the recovery of a saved thread
      return server as never;
    },
    serverOf: async () => server as never,
    events: events as never,
    live: (id) => liveConversations.has(id),
    hasThread: (id) => liveConversations.has(id) || savedConversations.has(id),
    shuttingDown: () => state.shuttingDown,
    recoveredEnd: (id) => recoveredEnds.get(id) ?? null,
    lastTurn: async (id) => { steps.push(`lastTurn ${id}`); return state.last; },
  };
  return {
    host, steps, starts, events, liveConversations, savedConversations, recoveredEnds, fail,
    settle: async (id) => { steps.push(`settle ${id}`); },
    get shuttingDown() { return state.shuttingDown; },
    set shuttingDown(value) { state.shuttingDown = value; },
    get last() { return state.last; },
    set last(value) { state.last = value; },
    turnStarted: (thread, turn) => { events.emit("turnStarted", thread, turn); },
    turnCompleted: (thread, turn, status, message) => { events.emit("turnCompleted", thread, turn, [], status, message ? { message } : null); },
  };
}
