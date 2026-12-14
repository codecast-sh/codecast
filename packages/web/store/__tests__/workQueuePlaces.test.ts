import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { useInboxStore } from "../inboxStore";

// The work queue's places (workQueue.places) are renumbered by the server on
// its own: the drain starts a row, a new row joins ahead. A drag or Start now
// writes places on the draft for an instant screen, and the server's next
// answer must always win, never a place the draft wrote: a held place outlives
// the row it names (a started session reading "Queued · 2nd" forever) or
// shares its number with a row that joined (two rows both 1st).

const places = () => useInboxStore.getState().workQueuePlaces;
const push = (p: Record<string, number>) => useInboxStore.getState().syncTable("workQueuePlaces", p);

describe("workQueuePlaces", () => {
  const owner = {};
  beforeEach(() => {
    useInboxStore.setState({ workQueuePlaces: null, pending: {} } as any);
    useInboxStore.getState()._setDispatch(async () => null, { owner });
    push({ a: 1, b: 2, c: 3 });
  });
  afterEach(() => useInboxStore.getState()._clearDispatch(owner));

  it("a drag shows at once", () => {
    useInboxStore.getState().moveQueuedStart("c", "a");
    expect(places()).toEqual({ c: 1, a: 2, b: 3 });
  });

  it("the drain starting a row between the drag and its echo leaves no stale place", () => {
    useInboxStore.getState().moveQueuedStart("c", "a");
    // The drain started a before the move landed, then the move's own answer.
    push({ b: 1, c: 2 });
    expect(places()).toEqual({ b: 1, c: 2 });
    push({ c: 1, b: 2 });
    expect(places()).toEqual({ c: 1, b: 2 });
    // Everything starts: nothing is left waiting, a and b included.
    push({});
    expect(places()).toEqual({});
    expect(Object.keys(useInboxStore.getState().pending ?? {}).filter((k) => k.startsWith("workQueuePlaces"))).toEqual([]);
  });

  it("a row joining ahead between the drag and its echo takes its own place", () => {
    useInboxStore.getState().moveQueuedStart("c", "a");
    push({ x: 1, a: 2, b: 3, c: 4 });
    expect(places()).toEqual({ x: 1, a: 2, b: 3, c: 4 });
    push({ x: 1, c: 2, a: 3, b: 4 });
    expect(places()).toEqual({ x: 1, c: 2, a: 3, b: 4 });
  });

  it("Start now takes the row out at once, and the server's next answer stands", () => {
    void useInboxStore.getState().startQueuedNow("a");
    expect(places()).toEqual({ b: 1, c: 2 });
    // A row joined ahead before the start landed, then the start's answer.
    push({ x: 1, a: 2, b: 3, c: 4 });
    expect(places()).toEqual({ x: 1, a: 2, b: 3, c: 4 });
    push({ x: 1, b: 2, c: 3 });
    expect(places()).toEqual({ x: 1, b: 2, c: 3 });
  });

  it("Start now ends the conversation's 'Waiting to start' at once, and a refused start puts it back", async () => {
    const row = (key: number | null) => ({ _id: "a", session_id: "s-a", start_queue_key: key, updated_at: 1 });
    useInboxStore.getState().syncTable("sessions", [row(5)] as any);
    const waiting = () => (useInboxStore.getState().sessions as any).a?.start_queue_key ?? null;
    expect(waiting()).toBe(5);
    await useInboxStore.getState().startQueuedNow("a");
    expect(waiting()).toBeNull();
    // The server answered and the session is still queued: its row wins.
    useInboxStore.getState().syncTable("sessions", [{ ...row(5), updated_at: 2 }] as any);
    expect(waiting()).toBe(5);
  });
});
