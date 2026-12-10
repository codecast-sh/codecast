import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { getFunctionName } from "convex/server";
import { bindConvex, joinCall } from "../calls/callManager";
import { useInboxStore } from "../../store/inboxStore";

// A JOIN THAT NEVER ANSWERS (ct-108521).
//
// The person presses Join huddle and the card reads "Joining…". joinCall paints
// phase "connecting" at once and only leaves it when the token mint, the media
// handshake, the mic and the seat have all resolved. When the app server is
// slow (requests were taking 43s on the replay) one of those never comes back,
// and nothing ends the wait: no timeout, no error, no retry. The card says
// "Joining…" for as long as the person keeps looking, and they press Join again
// not knowing whether the first press is doing anything.
//
// The contract this holds: a join that has made no progress within a minute
// stops saying "Joining" and says it failed, so the person can try again.

const ROOM = "huddle:stall";
const WINDOW_MS = 60_000;

type Timer = { id: number; fn: () => void; at: number; done: boolean };
let timers: Timer[] = [];
let nextId = 1;
let now = 0;
const realSetTimeout = globalThis.setTimeout;
const realClearTimeout = globalThis.clearTimeout;

async function flush() {
  for (let i = 0; i < 50; i++) await Promise.resolve();
}

/** Move the test's clock forward, firing every timer that falls due. */
async function advance(ms: number) {
  const end = now + ms;
  for (;;) {
    const due = timers.filter((t) => !t.done && t.at <= end).sort((a, b) => a.at - b.at)[0];
    if (!due) break;
    now = due.at;
    due.done = true;
    due.fn();
    await flush();
  }
  now = end;
  await flush();
}

let mints: string[] = [];

beforeEach(() => {
  timers = [];
  nextId = 1;
  now = 0;
  mints = [];
  globalThis.setTimeout = ((fn: () => void, ms?: number) => {
    const t = { id: nextId++, fn, at: now + (ms ?? 0), done: false };
    timers.push(t);
    return t.id;
  }) as any;
  globalThis.clearTimeout = ((id: any) => {
    const t = timers.find((x) => x.id === id);
    if (t) t.done = true;
  }) as any;
  // The control plane answers; the token mint (the request that was taking
  // 43s, and can take forever) never does.
  bindConvex({
    mutation: async () => ({}),
    action: (fn: any) => {
      mints.push(getFunctionName(fn));
      return new Promise(() => {});
    },
    query: async () => null,
  } as any);
  useInboxStore.getState().setCallState({ roomKey: null, phase: "idle", muted: true, error: null });
});

afterEach(() => {
  globalThis.setTimeout = realSetTimeout;
  globalThis.clearTimeout = realClearTimeout;
  useInboxStore.getState().setCallState({ roomKey: null, phase: "idle", muted: true, error: null });
  bindConvex(null as any);
});

describe("a join whose server never answers", () => {
  it("stops reading 'Joining' and says it failed within a minute", async () => {
    void joinCall(ROOM, { intent: "deliberate" });
    await flush();
    // The press paints at once, as it should.
    expect(useInboxStore.getState().call.phase).toBe("connecting");
    expect(mints.some((n) => n.endsWith("mintAccessToken"))).toBe(true);

    await advance(WINDOW_MS);

    const call = useInboxStore.getState().call;
    // Today: still { phase: "connecting", error: null } — "Joining…" forever.
    expect({ phase: call.phase, hasError: !!call.error }).toEqual({ phase: "error", hasError: true });
  });
});
