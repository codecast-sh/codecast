// A Convex deployment in memory, for benches that need the real client: the
// app's own ConvexReactClient connects to it over a stand-in WebSocket and
// speaks the real sync protocol (Connect, Authenticate, ModifyQuerySet,
// Transition), so every push is parsed, decoded and fanned out by the same
// code that runs in a browser tab, and the app's socket wrapper
// (recoveringWebSocket) sees every frame.
//
// A query is answered by `answer(udfPath, args)`: a value, or undefined to
// leave it loading forever (what the harness's fake client does for every
// query). `push(paths)` re-runs the named queries and sends what changed as
// one Transition, the way a backend commit does. `deliver` is timed by the
// caller: it dispatches one frame and returns once the frame's handler and
// the microtasks it queued have run, which is the main-thread hold a long
// animation frame attributes to DOMWebSocket.onmessage.
import { Base64 } from "convex/values";

type Json = any;
type Version = { querySet: number; ts: number; identity: number };
type Query = { udfPath: string; args: Json; last?: string };

const u64 = (n: number) => {
  const bytes = new Uint8Array(8);
  let v = BigInt(n);
  for (let i = 0; i < 8; i++) { bytes[i] = Number(v & 0xffn); v >>= 8n; }
  return Base64.fromByteArray(bytes);
};
const wireVersion = (v: Version) => ({ querySet: v.querySet, identity: v.identity, ts: u64(v.ts) });

export type FakeConvex = {
  /** The WebSocket class to hand the client (wrap it as the app does). */
  WebSocket: typeof WebSocket;
  /** Re-run every subscribed query whose path is listed and send what changed as one Transition. Resolves with the frame's hold in ms, or null when nothing changed. */
  push: (paths: string[]) => Promise<{ ms: number; bytes: number } | null>;
  /** Subscribed queries by path, for asserting what the app asked for. */
  subscribed: () => string[];
  /** Every frame the server sent, with its hold. */
  frames: Array<{ ms: number; bytes: number; kind: string }>;
  /** Settles once the client has sent nothing new for a macrotask. */
  idle: () => Promise<void>;
};

// After the frame's handler and every microtask it queued: a macrotask queued
// before the dispatch runs only once both are done, and before any task the
// handler scheduled (React's scheduler, timers).
// A profiler can wrap each frame (perf/liveStreamProfile.ts).
let frameHooks: { before?: () => void; after?: (ms: number, kind: string) => void } = {};
export function setFrameHooks(hooks: typeof frameHooks): void {
  frameHooks = hooks;
}

const afterTask = () => new Promise<void>((r) => setImmediate(r));
// The end of the frame's microtask checkpoint: a chain of microtasks long
// enough that every chain the frame started (promise continuations, React's
// sync flush) finishes inside it. A task cannot end it early, and no task the
// frame scheduled (React's scheduler, a timer) runs inside it.
const afterMicrotasks = async () => {
  for (let i = 0; i < 5000; i++) await null;
};

export function fakeConvex(answer: (udfPath: string, args: Json) => Json | undefined, opts: { onFrame?: (ms: number, bytes: number, kind: string) => void } = {}): FakeConvex {
  let socket: Socket | null = null;
  const queries = new Map<number, Query>();
  // The version the client holds: querySet follows its ModifyQuerySet
  // messages, identity its Authenticate, ts each transition.
  const version: Version = { querySet: 0, ts: 0, identity: 0 };
  let pending: Promise<unknown> = Promise.resolve();
  const frames: FakeConvex["frames"] = [];

  async function send(message: Json, kind: string): Promise<{ ms: number; bytes: number }> {
    const data = JSON.stringify(message);
    const s = socket;
    if (!s) return { ms: 0, bytes: 0 };
    frameHooks.before?.();
    const t0 = performance.now();
    s.receive(data);
    await afterMicrotasks();
    const ms = performance.now() - t0;
    frameHooks.after?.(ms, kind);
    frames.push({ ms, bytes: data.length, kind });
    opts.onFrame?.(ms, data.length, kind);
    return { ms, bytes: data.length };
  }

  function transition(modifications: Json[], next: Partial<Version>): Json {
    const start = { ...version };
    Object.assign(version, next, { ts: version.ts + 1 });
    return { type: "Transition", startVersion: wireVersion(start), endVersion: wireVersion(version), modifications };
  }

  function run(id: number, q: Query): Json | null {
    const value = answer(q.udfPath, q.args);
    if (value === undefined) return null;
    const json = JSON.stringify(value ?? null);
    if (json === q.last) return null;
    q.last = json;
    return { type: "QueryUpdated", queryId: id, value: value ?? null, logLines: [], journal: null };
  }

  // Client → server. Every reply goes out on a later task, as a network
  // round trip would, and in order.
  function onClientMessage(raw: string) {
    const msg = JSON.parse(raw);
    pending = pending.then(async () => {
      await afterTask();
      switch (msg.type) {
        case "Authenticate":
          await send(transition([], { identity: version.identity + 1 }), "auth");
          break;
        case "ModifyQuerySet": {
          const mods: Json[] = [];
          for (const m of msg.modifications) {
            if (m.type === "Add") {
              const q: Query = { udfPath: m.udfPath, args: m.args?.[0] ?? {} };
              queries.set(m.queryId, q);
              const mod = run(m.queryId, q);
              if (mod) mods.push(mod);
            } else if (m.type === "Remove") {
              queries.delete(m.queryId);
              mods.push({ type: "QueryRemoved", queryId: m.queryId });
            }
          }
          await send(transition(mods, { querySet: msg.newVersion }), "querySet");
          break;
        }
        case "Mutation":
          await send({ type: "MutationResponse", requestId: msg.requestId, success: true, result: null, ts: u64(version.ts), logLines: [] }, "mutation");
          break;
        case "Action":
          await send({ type: "ActionResponse", requestId: msg.requestId, success: true, result: null, logLines: [] }, "action");
          break;
        default:
          break;
      }
    });
  }

  // Listeners kept here rather than on an EventTarget: the harness swaps the
  // global Event for jsdom's, which the runtime's EventTarget refuses.
  type Ev = { type: string; data?: string; code?: number; reason?: string; wasClean?: boolean; stopImmediatePropagation: () => void };
  const event = (type: string, extra: Partial<Ev> = {}): Ev => ({ type, stopImmediatePropagation() { (this as any).stopped = true; }, ...extra });
  class Socket {
    private listeners = new Map<string, Array<{ fn: (ev: any) => void; once: boolean }>>();
    addEventListener(type: string, fn: (ev: any) => void, opts?: { once?: boolean }) {
      const list = this.listeners.get(type) ?? [];
      list.push({ fn, once: !!opts?.once });
      this.listeners.set(type, list);
    }
    removeEventListener(type: string, fn: (ev: any) => void) {
      this.listeners.set(type, (this.listeners.get(type) ?? []).filter((l) => l.fn !== fn));
    }
    dispatchEvent(ev: any) {
      for (const l of [...(this.listeners.get(ev.type) ?? [])]) {
        if (l.once) this.removeEventListener(ev.type, l.fn);
        l.fn(ev);
        if (ev.stopped) break;
      }
      return true;
    }
    static readonly CONNECTING = 0;
    static readonly OPEN = 1;
    static readonly CLOSING = 2;
    static readonly CLOSED = 3;
    readonly CONNECTING = 0;
    readonly OPEN = 1;
    readonly CLOSING = 2;
    readonly CLOSED = 3;
    readyState = 0;
    binaryType = "blob";
    bufferedAmount = 0;
    extensions = "";
    protocol = "";
    onopen: ((ev: any) => void) | null = null;
    onmessage: ((ev: any) => void) | null = null;
    onclose: ((ev: any) => void) | null = null;
    onerror: ((ev: any) => void) | null = null;
    constructor(public url: string) {
      socket = this;
      setTimeout(() => {
        this.readyState = 1;
        const ev = event("open");
        this.dispatchEvent(ev);
        this.onopen?.(ev);
      }, 0);
    }
    send(data: string) { onClientMessage(data); }
    close() {
      if (this.readyState === 3) return;
      this.readyState = 3;
      const ev = event("close", { code: 1000, reason: "", wasClean: true });
      this.dispatchEvent(ev);
      this.onclose?.(ev);
    }
    // A browser runs the attribute handler in the same dispatch as the
    // listeners, in the order they were added; Convex's is set first.
    receive(data: string) {
      const ev = event("message", { data });
      this.onmessage?.(ev);
      this.dispatchEvent(ev);
    }
  }

  return {
    WebSocket: Socket as unknown as typeof WebSocket,
    frames,
    subscribed: () => [...queries.values()].map((q) => q.udfPath),
    idle: async () => {
      for (let i = 0; i < 3; i++) { await pending; await afterTask(); }
    },
    push: async (paths) => {
      await pending;
      const mods: Json[] = [];
      for (const [id, q] of queries) {
        if (!paths.includes(q.udfPath)) continue;
        const mod = run(id, q);
        if (mod) mods.push(mod);
      }
      if (!mods.length) return null;
      const out = send(transition(mods, {}), "push");
      pending = out;
      return out;
    },
  };
}
