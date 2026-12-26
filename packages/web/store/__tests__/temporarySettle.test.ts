import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { useInboxStore } from "../inboxStore";
import { applyDispatchFailure } from "../../lib/dispatchBinding";
import { makeAppDispatch } from "../../lib/hostedKick";
import { setGestureChannelFactory } from "../gestureBridge";
import { setFollowerTee } from "../syncReplication";
import { registerTailRefetcher } from "../temporarySlice";
import { refusalWords, setDeleteNowRefusalReporter, settledDeleteNow } from "../temporaryDelete";
import { applyMutAsHost, recordingFollowerTee } from "./replicationTestKit";
import type { TemporaryRow } from "@codecast/shared/contracts/temporarySessions";

/** The dispatch the app runs: the server binding inside every wrapper it puts around it (lib/hostedKick), so what these prove is what the app sends through. */
const appDispatch = (call: Parameters<typeof makeAppDispatch>[0], state?: Parameters<typeof makeAppDispatch>[2]) => makeAppDispatch(call, async () => {}, state);

const ID = "k17temporaryconversationid000000";
const st = () => useInboxStore.getState();
const row = (over: Partial<TemporaryRow> = {}): TemporaryRow => ({ _id: ID, conversation_id: ID, phase: "active", created_at: 1000, ...over });
const sessionRow = (over: Record<string, unknown> = {}) => ({ _id: ID, session_id: ID, title: "One-off", agent_type: "claude_code", updated_at: 2000, ...over });
const pushSessions = (over: Record<string, unknown> = {}) => st().syncTable("sessions", [sessionRow(over)] as any);
const pushConversations = (over: Record<string, unknown> = {}) => st().syncTable("conversations", [{ _id: ID, ...over }] as any);
const pushTemporary = (rows: TemporaryRow[]) => st().syncTable("temporarySessions", rows as any);
const hiddenAt = () => ({ session: (st().sessions[ID] as any)?.temporary_expired_at ?? null, conversation: (st().conversations[ID] as any)?.temporary_expired_at ?? null });

// What the server pushes after it answered Delete now. The dispatch is the real binding, because the lock ids the write planted reach
// the settle only through it (lib/dispatchBinding), and the feeds spell the hiding as null the way the server's rows do.
const owner = {};
const bind = (answer: () => unknown) => st()._setDispatch(appDispatch(async () => answer()), { owner });
const lockKeys = () => Object.keys(st().pending).filter((k) => k.includes(ID));
const expiredPush = (at: number) => [row({ phase: "expired", expired_at: at, delete_at: at + 86_400_000 }), at] as const;
const pushAll = (temp: TemporaryRow[], hiding: number | null) => { pushSessions({ temporary_expired_at: hiding }); pushConversations({ temporary_expired_at: hiding }); pushTemporary(temp); };
const baseline = () => useInboxStore.setState({ temporarySessions: { [ID]: row() }, pending: {}, sessions: { [ID]: sessionRow() }, conversations: { [ID]: { _id: ID } }, currentSessionId: null } as any);

describe("what a server push does after Delete now was answered", () => {
  let answer: () => unknown;
  beforeEach(() => { answer = () => ({ status: "expired" }); baseline(); bind(() => answer()); });
  afterEach(() => st()._clearDispatch(owner));

  it("busy: the session stays on its clock through the pushes that follow, and no lock outlives them", async () => {
    answer = () => ({ status: "busy" });
    await expect(settledDeleteNow(st(), ID)).rejects.toThrow(/still running/);
    pushAll([row()], null);
    expect(st().temporarySessions[ID]).toMatchObject({ phase: "active" });
    expect(hiddenAt()).toEqual({ session: null, conversation: null });
    expect(lockKeys()).toEqual([]);
  });

  it("revived by a new message after the press: the session stays on its clock and the press says why", async () => {
    answer = () => ({ status: "revived" });
    await expect(settledDeleteNow(st(), ID)).rejects.toThrow(/new message/);
    pushAll([row()], null);
    expect(st().temporarySessions[ID]).toMatchObject({ phase: "active" });
    expect(hiddenAt()).toEqual({ session: null, conversation: null });
    expect(lockKeys()).toEqual([]);
  });

  // A Keep on another device takes the row out of the feed while the answer is on its way: the hiding this window painted has no row
  // to be taken back through, and stayed on the session for good.
  it("kept on another device while the answer was on its way: the row is gone and the hiding goes with the refusal", async () => {
    answer = () => { useInboxStore.setState({ temporarySessions: {} } as any); return { status: "permanent", reason: "kept" }; };
    // The press that waits is told the session was kept since the person looked: nothing on screen would say so.
    await expect(settledDeleteNow(st(), ID)).rejects.toThrow(/Kept/);
    expect(hiddenAt()).toEqual({ session: null, conversation: null });
    // The lock on a row that is gone is acked, and the first row the server sends for it retires it.
    pushAll([row()], null);
    expect(lockKeys()).toEqual([]);
  });

  it("changed since the person looked (another device kept and marked it again): the session stays on its clock and the press says why", async () => {
    answer = () => ({ status: "changed", rev: 6 });
    await expect(settledDeleteNow(st(), ID)).rejects.toThrow(/changed since you looked/);
    pushAll([row({ rev: 6 })], null);
    expect(st().temporarySessions[ID]).toMatchObject({ phase: "active", rev: 6 });
    expect(hiddenAt()).toEqual({ session: null, conversation: null });
    expect(lockKeys()).toEqual([]);
    expect(refusalWords({ status: "changed" })).toBe("This session changed since you looked, so it was not deleted");
  });

  it("a replay of a refusal is silent: the press that waits is not told twice", async () => {
    answer = () => ({ status: "revived", replay: true });
    await expect(settledDeleteNow(st(), ID)).resolves.toMatchObject({ status: "revived", replay: true });
  });

  it("permanent: the notice stays and the session stays in the lists through the pushes that follow", async () => {
    answer = () => ({ status: "permanent", reason: "plan" });
    await settledDeleteNow(st(), ID);
    pushAll([row({ phase: "permanent", permanent_reason: "plan" })], null);
    expect(st().temporarySessions[ID]).toMatchObject({ phase: "permanent", permanent_reason: "plan" });
    expect(hiddenAt()).toEqual({ session: null, conversation: null });
    expect(lockKeys()).toEqual([]);
  });

  it("expired, then a new message revives it on the server: the pushes bring it back here", async () => {
    await settledDeleteNow(st(), ID);
    expect(hiddenAt().session).toBeGreaterThan(0);
    const [temp, at] = expiredPush(Date.now() + 2500);
    pushAll([temp], at);
    expect(st().temporarySessions[ID].phase).toBe("expired");
    expect(hiddenAt()).toEqual({ session: at, conversation: at });
    expect(lockKeys()).toEqual([]);
    pushAll([row()], null);
    expect(st().temporarySessions[ID].phase).toBe("active");
    expect(hiddenAt()).toEqual({ session: null, conversation: null });
  });

  it("a push computed before the delete does not flash the session back while the answer is on its way", async () => {
    let release!: (v: unknown) => void;
    answer = () => new Promise((r) => { release = r; });
    const done = settledDeleteNow(st(), ID);
    await new Promise((r) => setTimeout(r, 0));
    pushAll([row()], null);
    expect(st().temporarySessions[ID].phase).toBe("expired");
    expect(hiddenAt().session).toBeGreaterThan(0);
    release({ status: "expired" });
    await done;
    const [temp, at] = expiredPush(Date.now() + 2500);
    pushAll([temp], at);
    expect(st().temporarySessions[ID].phase).toBe("expired");
    expect(hiddenAt()).toEqual({ session: at, conversation: at });
  });
});

// A write nobody waits for: the press lost its answer (retries ran out, the window closed) and the outbox sends the write again,
// through the same binding. There is no caller to settle it or to tell the person.
describe("Delete now sent again with no press waiting", () => {
  let answer: () => unknown;
  let told: unknown[];
  beforeEach(() => {
    answer = () => ({ status: "expired" });
    told = [];
    setDeleteNowRefusalReporter((o) => told.push(o));
    baseline();
    bind(() => answer());
  });
  afterEach(() => { setDeleteNowRefusalReporter(null); st()._clearDispatch(owner); });

  it("busy: the session goes back on its clock and the person is told once, in the press's words", async () => {
    answer = () => ({ status: "busy" });
    await st().deleteTemporaryNow(ID);
    expect(st().temporarySessions[ID]).toMatchObject({ phase: "active" });
    expect(hiddenAt()).toEqual({ session: null, conversation: null });
    expect(told).toEqual([{ status: "busy" }]);
    pushAll([row()], null);
    expect(lockKeys()).toEqual([]);
    expect(told).toHaveLength(1);
  });

  it("revived: the session goes back on its clock and the person is told once", async () => {
    answer = () => ({ status: "revived" });
    const reads: number[] = [];
    const unregister = registerTailRefetcher(ID, () => { reads.push(1); });
    await st().deleteTemporaryNow(ID);
    unregister();
    // The window's messages may differ from the server's with nothing new: it reads the end of the session once more.
    expect(reads).toEqual([1]);
    expect(st().temporarySessions[ID]).toMatchObject({ phase: "active" });
    expect(hiddenAt()).toEqual({ session: null, conversation: null });
    expect(told).toEqual([{ status: "revived" }]);
  });

  it("revived, answered to a press the server already applied (a replay): the session goes back and nobody is told again", async () => {
    answer = () => ({ status: "revived", replay: true });
    const reads: number[] = [];
    const unregister = registerTailRefetcher(ID, () => { reads.push(1); });
    await st().deleteTemporaryNow(ID);
    unregister();
    expect(st().temporarySessions[ID]).toMatchObject({ phase: "active" });
    expect(hiddenAt()).toEqual({ session: null, conversation: null });
    expect(told).toEqual([]);
    // A replay answers a press the server already decided: the end of the session did not change under it, so nothing is read.
    expect(reads).toEqual([]);
  });

  it("a press waiting on a replay's answer is not rejected with a refusal either", async () => {
    answer = () => ({ status: "revived", replay: true });
    await expect(settledDeleteNow(st(), ID)).resolves.toMatchObject({ status: "revived", replay: true });
  });

  it("a lost busy answer sent again says busy, not revived", async () => {
    answer = () => ({ status: "busy" });
    await st().deleteTemporaryNow(ID);
    baseline();
    await st().deleteTemporaryNow(ID);
    expect(told).toEqual([{ status: "busy" }, { status: "busy" }]);
    expect(refusalWords({ status: "busy" })).toMatch(/still running/);
  });

  it("kept by the person elsewhere: told in words of its own, not the generic one", async () => {
    answer = () => ({ status: "permanent", reason: "kept", rev: 4 });
    await st().deleteTemporaryNow(ID);
    // The kept row, as the feed sends it: a session the person kept has no notice to dismiss.
    expect(st().temporarySessions[ID]).toMatchObject({ phase: "kept", rev: 4 });
    expect(st().temporarySessions[ID]?.permanent_reason).toBeUndefined();
    expect(told).toEqual([{ status: "permanent", reason: "kept", rev: 4 }]);
    expect(refusalWords({ status: "permanent", reason: "kept" })).toMatch(/you chose to keep it/);
    expect(refusalWords({ status: "permanent", reason: "kept" })).not.toMatch(/something outside it/);
    expect(refusalWords({ status: "permanent", reason: "plan" })).toMatch(/created a plan/);
    expect(refusalWords({ status: "revived" })).toBe("A new message came in, so this session was not deleted");
  });

  it("permanent: the row becomes the notice and the person is told once", async () => {
    answer = () => ({ status: "permanent", reason: "plan" });
    await st().deleteTemporaryNow(ID);
    expect(st().temporarySessions[ID]).toMatchObject({ phase: "permanent", permanent_reason: "plan" });
    expect(hiddenAt()).toEqual({ session: null, conversation: null });
    expect(told).toEqual([{ status: "permanent", reason: "plan" }]);
  });

  it("expired: nothing to tell, and the locks still settle for the server's rows", async () => {
    await st().deleteTemporaryNow(ID);
    expect(told).toEqual([]);
    const [temp, at] = expiredPush(Date.now() + 2500);
    pushAll([temp], at);
    expect(lockKeys()).toEqual([]);
    expect(hiddenAt()).toEqual({ session: at, conversation: at });
  });

  it("a press that is waiting tells its own refusal, so the binding stays quiet", async () => {
    answer = () => ({ status: "busy" });
    await expect(settledDeleteNow(st(), ID)).rejects.toThrow(/still running/);
    answer = () => ({ status: "permanent", reason: "task" });
    baseline();
    await settledDeleteNow(st(), ID);
    expect(told).toEqual([]);
  });

  it("a press that gave up before the answer leaves no claim behind: the replayed answer is told", async () => {
    answer = () => { throw new Error("Uncaught Error: refused"); };
    await expect(settledDeleteNow(st(), ID)).rejects.toThrow();
    baseline();
    answer = () => ({ status: "busy" });
    await st().deleteTemporaryNow(ID);
    expect(told).toEqual([{ status: "busy" }]);
  });
});

type Followed = { muts: any[]; settle: any };
/** What a follower window sends the host for one press: its mirrored paint and release muts, and the settle it broadcasts on the answer. */
async function followerDoes(press: () => Promise<unknown>, answer: () => unknown): Promise<Followed> {
  const muts: any[] = [];
  const gestures: any[] = [];
  setGestureChannelFactory(() => ({ postMessage: (d: any) => gestures.push(structuredClone(d)), addEventListener() {}, removeEventListener() {}, close() {} }) as unknown as BroadcastChannel);
  setFollowerTee(st(), recordingFollowerTee(muts));
  bind(answer);
  st()._setDispatchError(applyDispatchFailure);
  try {
    await press().catch(() => undefined);
    // The failure handler offers what the window holds once the engine's rollback ran, a task later.
    await new Promise((r) => setTimeout(r, 0));
  } finally {
    setFollowerTee(st(), null);
    setGestureChannelFactory(null);
    st()._clearDispatch(owner);
    st()._setDispatchError(() => {});
  }
  return { muts, settle: gestures.find((g) => g.kind === "settle") };
}

// Two windows: a follower's press reaches the sync host as a mirrored paint under the host's own locks. The host hears of the answer
// through the settle the follower broadcasts, and the server's pushes then retire those locks.
describe("Delete now pressed in a follower window", () => {
  const press = (outcome: unknown) => followerDoes(() => settledDeleteNow(st(), ID), () => outcome);
  // The same store, reset to the host's side: the follower's paint arrives as a mut, and its settle as a gesture.
  // The two travel on their own channels, so the settle can arrive after the muts or between the paint and the refusal.
  const hostHears = ({ muts, settle }: Followed, order: "muts first" | "settle second" = "muts first") => {
    baseline();
    const heard: Array<() => void> = muts.filter((x) => x.type === "mut").map((m) => () => applyMutAsHost(m.updates));
    if (settle) heard.splice(order === "muts first" ? heard.length : 1, 0, () => st().applyGestureBridge(settle as any));
    for (const hear of heard) hear();
  };
  beforeEach(baseline);

  it("the host holds the follower's paint under mirrored locks until the follower's settle arrives", async () => {
    const heard = await press({ status: "busy" });
    expect(heard.settle).toBeDefined();
    baseline();
    applyMutAsHost(heard.muts.find((x) => x.type === "mut").updates);
    expect(st().temporarySessions[ID].phase).toBe("expired");
    expect(lockKeys().length).toBeGreaterThan(0);
  });

  it("a refusal in a window that painted nothing sends the host nothing", async () => {
    useInboxStore.setState({ temporarySessions: {}, pending: {} } as any);
    const heard = await followerDoes(() => st().deleteTemporaryNow(ID), () => ({ status: "busy" }));
    expect(heard.muts.filter((x) => x.type === "mut")).toEqual([]);
  });

  // The session was kept on another device while the answer was on its way: the row left the feed, the hiding this window painted
  // (and mirrored to the host under its locks) has no row to be taken back through.
  it("a refusal after the row left the feed still takes the hiding back, here and on the host", async () => {
    const heard = await followerDoes(
      () => st().deleteTemporaryNow(ID),
      () => { useInboxStore.setState({ temporarySessions: {} } as any); return { status: "permanent", reason: "kept" }; },
    );
    expect(hiddenAt()).toEqual({ session: null, conversation: null });
    hostHears(heard);
    expect(hiddenAt()).toEqual({ session: null, conversation: null });
    useInboxStore.setState({ temporarySessions: {} } as any);
    pushAll([row()], null);
    expect(lockKeys()).toEqual([]);
  });

  it("revived: the host's session is back on its clock before any push, with no lock left", async () => {
    hostHears(await press({ status: "revived" }));
    expect(st().temporarySessions[ID]).toEqual(row());
    expect(hiddenAt()).toEqual({ session: null, conversation: null });
    expect(lockKeys()).toEqual([]);
  });

  // "changed" is a refusal like "revived": the host mirrored the paint and has no push coming (the server wrote nothing).
  for (const order of ["muts first", "settle second"] as const) it(`changed: the host's session is back on its clock before any push (${order})`, async () => {
    hostHears(await press({ status: "changed", rev: 3 }), order);
    expect(st().temporarySessions[ID]).toEqual(row());
    expect(hiddenAt()).toEqual({ session: null, conversation: null });
    expect(lockKeys()).toEqual([]);
  });

  it("busy: the host's session is back on its clock after the server's next pushes, with no lock left", async () => {
    hostHears(await press({ status: "busy" }));
    pushAll([row()], null);
    expect(st().temporarySessions[ID]).toMatchObject({ phase: "active" });
    expect(hiddenAt()).toEqual({ session: null, conversation: null });
    expect(lockKeys()).toEqual([]);
  });

  it("permanent: the host shows the notice the server holds, and no lock is left", async () => {
    hostHears(await press({ status: "permanent", reason: "plan" }));
    pushAll([row({ phase: "permanent", permanent_reason: "plan" })], null);
    expect(st().temporarySessions[ID]).toMatchObject({ phase: "permanent", permanent_reason: "plan" });
    expect(hiddenAt()).toEqual({ session: null, conversation: null });
    expect(lockKeys()).toEqual([]);
  });

  // The server writes nothing for a busy answer and an active row carries no clock, so no push may ever come to correct the host.
  for (const order of ["muts first", "settle second"] as const) it(`busy: the host takes the refusal from the follower itself, before any push (${order})`, async () => {
    hostHears(await press({ status: "busy" }), order);
    expect(st().temporarySessions[ID]).toEqual(row());
    expect(hiddenAt()).toEqual({ session: null, conversation: null });
    expect(lockKeys()).toEqual([]);
  });

  for (const order of ["muts first", "settle second"] as const) it(`permanent: the host shows the notice before any push (${order})`, async () => {
    hostHears(await press({ status: "permanent", reason: "plan" }), order);
    expect(st().temporarySessions[ID]).toEqual(row({ phase: "permanent", permanent_reason: "plan" }));
    expect(hiddenAt()).toEqual({ session: null, conversation: null });
    expect(lockKeys()).toEqual([]);
  });

  it("expired, then revived by a new message: the host follows the server both ways and no lock is left", async () => {
    hostHears(await press({ status: "expired" }));
    const [temp, at] = expiredPush(Date.now() + 2500);
    pushAll([temp], at);
    expect(st().temporarySessions[ID].phase).toBe("expired");
    expect(hiddenAt()).toEqual({ session: at, conversation: at });
    expect(lockKeys()).toEqual([]);
    pushAll([row()], null);
    expect(st().temporarySessions[ID].phase).toBe("active");
    expect(hiddenAt()).toEqual({ session: null, conversation: null });
  });
});

// The same question for the other controls: after the server refused the write (or answered it), do the pushes that follow show what
// the server holds, and does no lock of the write outlive it?
describe("the other controls and the pushes after their answer", () => {
  const owner = {};
  let answer: (action: string) => unknown;
  const locks = () => Object.keys(st().pending).filter((k) => k.includes(ID) || k.startsWith("temporarySettings"));
  beforeEach(() => {
    answer = () => null;
    useInboxStore.setState({ temporarySessions: {}, temporarySettings: null, pending: {}, sessions: { [ID]: sessionRow() }, conversations: { [ID]: { _id: ID } }, currentSessionId: null } as any);
    st()._setDispatch(async (action: string) => answer(action), { owner });
  });
  afterEach(() => st()._clearDispatch(owner));
  const refuse = () => { answer = () => { throw new Error("Uncaught Error: refused"); }; };

  it("a refused mark leaves no row and no lock, and the server's row shows when it arrives", async () => {
    refuse();
    await expect(st().markTemporary(ID)).rejects.toThrow();
    expect(st().temporarySessions[ID]).toBeUndefined();
    expect(locks()).toEqual([]);
    pushTemporary([row()]);
    expect(st().temporarySessions[ID]).toMatchObject({ phase: "active" });
  });

  it("an answered mark leaves no lock once the server's row arrives, and the row leaves with the feed when the session is kept elsewhere", async () => {
    await st().markTemporary(ID);
    pushTemporary([row({ created_at: Date.now() + 7 })]);
    expect(locks()).toEqual([]);
    pushTemporary([]);
    expect(st().temporarySessions[ID]).toBeUndefined();
  });

  // A Make temporary sent again after the person kept the session elsewhere: the server ignores it and says what it holds.
  it("a mark the server ignored takes the painted row back and leaves no lock", async () => {
    // The real binding: the answer is settled where the dispatch succeeds.
    st()._clearDispatch(owner);
    st()._setDispatch(appDispatch(async () => ({ phase: "permanent", ignored: true })), { owner });
    await st().markTemporary(ID);
    expect(st().temporarySessions[ID]).toBeUndefined();
    expect(locks()).toEqual([]);
    pushTemporary([]);
    expect(st().temporarySessions[ID]).toBeUndefined();
  });

  it("a mark the server applied keeps the painted row", async () => {
    st()._clearDispatch(owner);
    st()._setDispatch(appDispatch(async () => ({ phase: "active" })), { owner });
    await st().markTemporary(ID);
    expect(st().temporarySessions[ID]).toMatchObject({ phase: "active" });
  });

  it("a refused Keep brings the row and the hiding back, with no lock left to hold them against a push", async () => {
    const at = 5000;
    useInboxStore.setState({ temporarySessions: { [ID]: row({ phase: "expired", expired_at: at, delete_at: at + 86_400_000 }) }, sessions: { [ID]: sessionRow({ temporary_expired_at: at }) }, conversations: { [ID]: { _id: ID, temporary_expired_at: at } } } as any);
    refuse();
    await expect(st().keepTemporary(ID)).rejects.toThrow();
    expect(st().temporarySessions[ID]).toMatchObject({ phase: "expired" });
    expect(hiddenAt()).toEqual({ session: at, conversation: at });
    expect(locks()).toEqual([]);
    pushSessions({ temporary_expired_at: null });
    pushConversations({ temporary_expired_at: null });
    pushTemporary([row()]);
    expect(st().temporarySessions[ID].phase).toBe("active");
    expect(hiddenAt()).toEqual({ session: null, conversation: null });
  });

  it("Keep answered leaves no lock that would hold the next expiry back", async () => {
    const at = 5000;
    useInboxStore.setState({ temporarySessions: { [ID]: row({ phase: "expired", expired_at: at, delete_at: at + 86_400_000 }) }, sessions: { [ID]: sessionRow({ temporary_expired_at: at }) }, conversations: { [ID]: { _id: ID, temporary_expired_at: at } } } as any);
    await st().keepTemporary(ID);
    pushSessions({});
    pushConversations({});
    pushTemporary([]);
    expect(locks()).toEqual([]);
    const later = Date.now() + 5000;
    pushAll2([row({ phase: "expired", expired_at: later, delete_at: later + 86_400_000 })], later);
    expect(st().temporarySessions[ID].phase).toBe("expired");
    expect(hiddenAt()).toEqual({ session: later, conversation: later });
  });

  it("a refused dismiss brings the notice back, and a dismissed one can return when the session turns ordinary again", async () => {
    const notice = row({ phase: "permanent", permanent_reason: "task" });
    useInboxStore.setState({ temporarySessions: { [ID]: notice } } as any);
    refuse();
    await expect(st().dismissTemporaryNotice(ID)).rejects.toThrow();
    expect(st().temporarySessions[ID]).toMatchObject({ phase: "permanent" });
    expect(locks()).toEqual([]);
    answer = () => null;
    await st().dismissTemporaryNotice(ID);
    pushTemporary([]);
    expect(locks()).toEqual([]);
    pushTemporary([row({ phase: "permanent", permanent_reason: "plan" })]);
    expect(st().temporarySessions[ID]).toMatchObject({ phase: "permanent", permanent_reason: "plan" });
  });

  it("a refused idle limit shows the server's again, and an answered one yields to the limit another device sets later", async () => {
    useInboxStore.setState({ temporarySettings: { idle_ms: 3_600_000, default_idle_ms: 3_600_000 } } as any);
    refuse();
    await expect(st().setTemporaryIdle(4 * 3_600_000)).rejects.toThrow();
    expect(st().temporarySettings!.idle_ms).toBe(3_600_000);
    expect(locks()).toEqual([]);
    answer = () => null;
    await st().setTemporaryIdle(4 * 3_600_000);
    st().syncTable("temporarySettings", { idle_ms: 4 * 3_600_000, default_idle_ms: 3_600_000 } as any);
    st().syncTable("temporarySettings", { idle_ms: 24 * 3_600_000, default_idle_ms: 3_600_000 } as any);
    expect(st().temporarySettings!.idle_ms).toBe(24 * 3_600_000);
    expect(locks()).toEqual([]);
  });

  function pushAll2(temp: TemporaryRow[], at: number) { pushSessions({ temporary_expired_at: at }); pushConversations({ temporary_expired_at: at }); pushTemporary(temp); }
});

// Keep, Make temporary, Dismiss and the idle limit have no answer to settle on: the host's mirror of a follower's press has to end
// either way, refused (the follower's release reaches it) or answered (the server's pushes are the echo).
describe("the other controls pressed in a follower window", () => {
  const refuse = () => { throw new Error("Uncaught Error: refused"); };
  const hostApplies = ({ muts, settle }: Followed) => {
    for (const m of muts.filter((x) => x.type === "mut")) applyMutAsHost(m.updates);
    if (settle) st().applyGestureBridge(settle as any);
  };
  const expiredAt = 5000;
  const expiredBase = () => useInboxStore.setState({
    temporarySessions: { [ID]: row({ phase: "expired", expired_at: expiredAt, delete_at: expiredAt + 86_400_000 }) }, pending: {},
    sessions: { [ID]: sessionRow({ temporary_expired_at: expiredAt }) }, conversations: { [ID]: { _id: ID, temporary_expired_at: expiredAt } }, temporarySettings: { idle_ms: 3_600_000, default_idle_ms: 3_600_000 },
  } as any);
  const settingsLocks = () => Object.keys(st().pending).filter((k) => k.startsWith("temporarySettings"));

  it("a refused Keep: the host's row and hiding come back and no lock is left", async () => {
    expiredBase();
    const sent = await followerDoes(() => st().keepTemporary(ID), refuse);
    expiredBase();
    hostApplies(sent);
    expect(st().temporarySessions[ID]).toMatchObject({ phase: "expired" });
    expect(hiddenAt()).toEqual({ session: expiredAt, conversation: expiredAt });
    expect(lockKeys()).toEqual([]);
  });

  it("an answered Keep: the host follows the server's pushes and no lock is left", async () => {
    expiredBase();
    const sent = await followerDoes(() => st().keepTemporary(ID), () => null);
    expiredBase();
    hostApplies(sent);
    pushAll([], null);
    expect(st().temporarySessions[ID]).toBeUndefined();
    expect(hiddenAt()).toEqual({ session: null, conversation: null });
    expect(lockKeys()).toEqual([]);
    const later = Date.now() + 5000;
    pushAll([row({ phase: "expired", expired_at: later, delete_at: later + 86_400_000 })], later);
    expect(st().temporarySessions[ID].phase).toBe("expired");
    expect(hiddenAt()).toEqual({ session: later, conversation: later });
  });

  it("an answered dismiss: the host's notice goes with it, and the host shows the session's next notice", async () => {
    const notice = row({ phase: "permanent", permanent_reason: "task" });
    const base = () => useInboxStore.setState({ temporarySessions: { [ID]: notice }, pending: {}, sessions: { [ID]: sessionRow() }, conversations: { [ID]: { _id: ID } } } as any);
    base();
    const sent = await followerDoes(() => st().dismissTemporaryNotice(ID), () => null);
    base();
    hostApplies(sent);
    expect(st().temporarySessions[ID]).toBeUndefined();
    pushTemporary([row({ phase: "permanent", permanent_reason: "plan" })]);
    expect(st().temporarySessions[ID]).toMatchObject({ phase: "permanent", permanent_reason: "plan" });
    expect(lockKeys().filter((k) => k.startsWith("temporarySessions"))).toEqual([]);
  });

  it("a Keep the server ignored because the session is active: the host's row is the answer's, not erased", async () => {
    const active = { phase: "active", rev: 7, ignored: true, created_at: 4000 };
    baseline();
    const sent = await followerDoes(() => st().keepTemporary(ID), () => active);
    expect(st().temporarySessions[ID]).toMatchObject({ phase: "active", rev: 7, created_at: 4000 });
    baseline();
    useInboxStore.setState({ temporarySessions: { [ID]: row({ rev: 7, created_at: 4000 }) } } as any);
    hostApplies(sent);
    expect(st().temporarySessions[ID]).toMatchObject({ phase: "active", rev: 7, created_at: 4000 });
    pushAll([row({ rev: 8, created_at: 4000 })], null);
    expect(st().temporarySessions[ID]).toMatchObject({ phase: "active", rev: 8 });
    expect(lockKeys()).toEqual([]);
  });

  it("a mark the server ignored: the host's painted row goes too", async () => {
    baseline();
    useInboxStore.setState({ temporarySessions: {} } as any);
    const sent = await followerDoes(() => st().markTemporary(ID), () => ({ phase: "permanent", ignored: true }));
    expect(st().temporarySessions[ID]).toBeUndefined();
    baseline();
    useInboxStore.setState({ temporarySessions: {} } as any);
    hostApplies(sent);
    expect(st().temporarySessions[ID]).toBeUndefined();
    expect(lockKeys()).toEqual([]);
  });

  it("a refused mark: the host holds no row and no lock", async () => {
    baseline();
    useInboxStore.setState({ temporarySessions: {} } as any);
    const sent = await followerDoes(() => st().markTemporary(ID), refuse);
    baseline();
    useInboxStore.setState({ temporarySessions: {} } as any);
    hostApplies(sent);
    expect(st().temporarySessions[ID]).toBeUndefined();
    expect(lockKeys()).toEqual([]);
  });

  it("an answered mark: the host takes the server's row and no lock is left", async () => {
    baseline();
    useInboxStore.setState({ temporarySessions: {} } as any);
    const sent = await followerDoes(() => st().markTemporary(ID), () => null);
    baseline();
    useInboxStore.setState({ temporarySessions: {} } as any);
    hostApplies(sent);
    pushTemporary([row({ created_at: Date.now() + 7 })]);
    expect(st().temporarySessions[ID]).toMatchObject({ phase: "active" });
    expect(lockKeys()).toEqual([]);
    pushTemporary([]);
    expect(st().temporarySessions[ID]).toBeUndefined();
  });

  it("a refused dismiss and an answered one leave the host no lock, and a notice can return after", async () => {
    const notice = row({ phase: "permanent", permanent_reason: "task" });
    const base = () => useInboxStore.setState({ temporarySessions: { [ID]: notice }, pending: {} } as any);
    base();
    const refused = await followerDoes(() => st().dismissTemporaryNotice(ID), refuse);
    base();
    hostApplies(refused);
    expect(st().temporarySessions[ID]).toMatchObject({ phase: "permanent" });
    expect(lockKeys()).toEqual([]);
    base();
    const answered = await followerDoes(() => st().dismissTemporaryNotice(ID), () => null);
    base();
    hostApplies(answered);
    pushTemporary([]);
    expect(lockKeys()).toEqual([]);
    pushTemporary([row({ phase: "permanent", permanent_reason: "plan" })]);
    expect(st().temporarySessions[ID]).toMatchObject({ phase: "permanent", permanent_reason: "plan" });
  });

  it("a refused idle limit and an answered one leave the host no lock, and another device's limit shows after", async () => {
    expiredBase();
    const refused = await followerDoes(() => st().setTemporaryIdle(4 * 3_600_000), refuse);
    expiredBase();
    hostApplies(refused);
    expect(st().temporarySettings!.idle_ms).toBe(3_600_000);
    expect(settingsLocks()).toEqual([]);
    expiredBase();
    const answered = await followerDoes(() => st().setTemporaryIdle(4 * 3_600_000), () => null);
    expiredBase();
    hostApplies(answered);
    st().syncTable("temporarySettings", { idle_ms: 4 * 3_600_000, default_idle_ms: 3_600_000 } as any);
    st().syncTable("temporarySettings", { idle_ms: 24 * 3_600_000, default_idle_ms: 3_600_000 } as any);
    expect(st().temporarySettings!.idle_ms).toBe(24 * 3_600_000);
    expect(settingsLocks()).toEqual([]);
  });
});

// Every press that takes a row out of the store, or paints one in, leaves a lock on it, and the answer or the refusal is what retires
// it. A lock left behind hides every later state of the session in that window, so each press is run both ways here, and the row is
// then handed the feed's next state.
describe("no press leaves a lock that hides the session's later states", () => {
  const owner = {};
  type Case = { name: string; start: TemporaryRow | null; press: () => Promise<unknown>; answer: unknown; shows: Partial<TemporaryRow> | null };
  const kept = (rev: number) => row({ phase: "kept", rev });
  const cases: Case[] = [
    { name: "Keep", start: row({ rev: 2 }), press: () => st().keepTemporary(ID), answer: { phase: "permanent", rev: 3 }, shows: { phase: "kept", rev: 3 } },
    { name: "dismissing a notice", start: row({ phase: "permanent", permanent_reason: "plan", rev: 2 }), press: () => st().dismissTemporaryNotice(ID), answer: null, shows: null },
    { name: "Delete now answered kept", start: row({ rev: 2 }), press: () => st().deleteTemporaryNow(ID), answer: { status: "permanent", reason: "kept", rev: 4 }, shows: { phase: "kept", rev: 4 } },
    { name: "Make temporary over a kept session, kept since", start: kept(2), press: () => st().markTemporary(ID), answer: { phase: "permanent", ignored: true, reason: "kept", rev: 4 }, shows: { phase: "kept", rev: 4 } },
    { name: "Make temporary", start: null, press: () => st().markTemporary(ID), answer: { phase: "active", rev: 1 }, shows: { phase: "active" } },
  ];
  const locksOnRow = () => Object.keys(st().pending).filter((k) => k.startsWith(`temporarySessions:${ID}`));
  const begin = (c: Case) => {
    useInboxStore.setState({ temporarySessions: c.start ? { [ID]: c.start } : {}, pending: {}, sessions: { [ID]: sessionRow() }, conversations: { [ID]: { _id: ID } }, currentSessionId: null } as any);
  };
  afterEach(() => { st()._clearDispatch(owner); st()._setDispatchError(() => {}); });

  for (const c of cases) {
    it(`${c.name}, answered: the feed's next state shows`, async () => {
      begin(c);
      st()._setDispatch(appDispatch(async () => c.answer), { owner });
      await c.press().catch(() => undefined);
      await new Promise((r) => setTimeout(r, 0));
      if (c.shows) expect(st().temporarySessions[ID]).toMatchObject(c.shows);
      else expect(st().temporarySessions[ID]).toBeUndefined();
      // The session turns up temporary again (a Make temporary from another device), then expires, then is kept: each shows.
      pushTemporary([row({ rev: 20 })]);
      expect(st().temporarySessions[ID]).toMatchObject({ phase: "active", rev: 20 });
      pushTemporary([row({ phase: "expired", rev: 21, expired_at: 9, delete_at: 99 })]);
      expect(st().temporarySessions[ID]).toMatchObject({ phase: "expired", rev: 21 });
      pushTemporary([kept(22)]);
      expect(st().temporarySessions[ID]).toMatchObject({ phase: "kept", rev: 22 });
      expect(locksOnRow().filter((k) => !k.endsWith(":phase"))).toEqual([]);
    });

    it(`${c.name}, refused for good: the row is as it was and the feed's next state shows`, async () => {
      begin(c);
      st()._setDispatch(appDispatch(async () => { throw new Error("Uncaught Error: Only a session of its own can be temporary"); }), { owner });
      st()._setDispatchError(applyDispatchFailure);
      await c.press().catch(() => undefined);
      await new Promise((r) => setTimeout(r, 0));
      expect(st().temporarySessions[ID]).toEqual(c.start ?? undefined);
      expect(hiddenAt()).toEqual({ session: null, conversation: null });
      pushTemporary([row({ rev: 20 })]);
      expect(st().temporarySessions[ID]).toMatchObject({ phase: "active", rev: 20 });
      pushTemporary([kept(22)]);
      expect(st().temporarySessions[ID]).toMatchObject({ phase: "kept", rev: 22 });
    });
  }

  it("a Make temporary refused for good over a kept session keeps the kept row's own revision and age, and a Keep after it works", async () => {
    useInboxStore.setState({ temporarySessions: { [ID]: row({ phase: "kept", rev: 6, created_at: 5 }) }, pending: {}, sessions: { [ID]: sessionRow() }, conversations: { [ID]: { _id: ID } } } as any);
    st()._setDispatch(appDispatch(async (a) => { if (a.action === "markTemporary") throw new Error("Uncaught Error: Only a session of its own can be temporary"); return { phase: "permanent", rev: 8 }; }), { owner });
    st()._setDispatchError(applyDispatchFailure);
    await st().markTemporary(ID).catch(() => undefined);
    await new Promise((r) => setTimeout(r, 0));
    expect(st().temporarySessions[ID]).toEqual({ _id: ID, conversation_id: ID, phase: "kept", rev: 6, created_at: 5 });
    expect(locksOnRow()).toEqual([]);
    await st().keepTemporary(ID);
    await new Promise((r) => setTimeout(r, 0));
    pushTemporary([row({ rev: 9 })]);
    expect(st().temporarySessions[ID]).toMatchObject({ phase: "active", rev: 9 });
  });

  // A Keep whose answer was lost and which the server then ignored on its resend (the phone made the session temporary again in
  // between, or it expired): the Keep took the row out of this window and left a lock that swallows the feed's row, and no push comes
  // for a feed that did not change. The answer draws the row it describes.
  const ignoredKeeps = [
    { phase: "active", rev: 7, ignored: true, created_at: 4000 },
    { phase: "expired", rev: 7, ignored: true, created_at: 4000, expired_at: 9000, delete_at: 99_000 },
  ];
  for (const answer of ignoredKeeps) {
    it(`a resent Keep the server ignored because the session is ${answer.phase} shows that row, and the feed's next state shows after it`, async () => {
      useInboxStore.setState({ temporarySessions: {}, pending: {}, sessions: { [ID]: sessionRow() }, conversations: { [ID]: { _id: ID } } } as any);
      st()._setDispatch(appDispatch(async () => answer), { owner });
      await st().keepTemporary(ID);
      await new Promise((r) => setTimeout(r, 0));
      expect(st().temporarySessions[ID]).toEqual({ _id: ID, conversation_id: ID, phase: answer.phase, rev: 7, created_at: 4000, ...(answer.phase === "expired" ? { expired_at: 9000, delete_at: 99_000 } : {}) });
      expect(locksOnRow()).toEqual([]);
      pushTemporary([kept(8)]);
      expect(st().temporarySessions[ID]).toMatchObject({ phase: "kept", rev: 8 });
    });
  }

  it("a Keep the server ignored because the session is being deleted, or is kept by something pointing at it, draws no kept row", async () => {
    for (const answer of [{ phase: "deleting", rev: 3, ignored: true, created_at: 1 }, { phase: "permanent", rev: 3, permanent_reason: "plan", created_at: 1 }]) {
      useInboxStore.setState({ temporarySessions: {}, pending: {}, sessions: { [ID]: sessionRow() }, conversations: { [ID]: { _id: ID } } } as any);
      st()._setDispatch(appDispatch(async () => answer), { owner });
      await st().keepTemporary(ID);
      await new Promise((r) => setTimeout(r, 0));
      expect(st().temporarySessions[ID]).toBeUndefined();
      expect(locksOnRow()).toEqual([]);
    }
  });

  it("an answered Make temporary forgets what it painted over, so no later failure puts a stale row back", async () => {
    const { __temporarySimSlots } = await import("../temporarySlice");
    useInboxStore.setState({ temporarySessions: { [ID]: row({ phase: "kept", rev: 6 }) }, pending: {}, sessions: { [ID]: sessionRow() }, conversations: { [ID]: { _id: ID } } } as any);
    st()._setDispatch(appDispatch(async () => ({ phase: "active", rev: 7 })), { owner });
    await st().markTemporary(ID);
    await new Promise((r) => setTimeout(r, 0));
    expect(__temporarySimSlots().get().paintedOver.has(ID)).toBe(false);
  });

  it("the mark's paint is a new row: it takes the age of the press, not the kept row's", async () => {
    useInboxStore.setState({ temporarySessions: { [ID]: row({ phase: "kept", rev: 6, created_at: 5 }) }, pending: {} } as any);
    st()._setDispatch(async () => null, { owner });
    await st().markTemporary(ID);
    expect(st().temporarySessions[ID]!.created_at).toBeGreaterThan(1_000_000);
  });

  it("a refused mark does not take back a row the feed brought since", async () => {
    useInboxStore.setState({ temporarySessions: { [ID]: kept(6) }, pending: {}, sessions: { [ID]: sessionRow() }, conversations: { [ID]: { _id: ID } } } as any);
    let fail!: () => void;
    st()._setDispatch(appDispatch(() => new Promise((_, rej) => { fail = () => rej(new Error("Uncaught Error: Only a session of its own can be temporary")); })), { owner });
    st()._setDispatchError(applyDispatchFailure);
    const mark = st().markTemporary(ID).catch(() => undefined);
    pushTemporary([row({ rev: 7 })]);
    fail();
    await mark;
    await new Promise((r) => setTimeout(r, 0));
    expect(st().temporarySessions[ID]).toMatchObject({ phase: "active", rev: 7 });
  });
});

// An answer is about the row as the server held it when it answered. The feed may have brought a newer row by the time the answer is
// read here, and then the answer must not put the older state on screen.
describe("an answer behind the feed", () => {
  const owner = {};
  beforeEach(() => useInboxStore.setState({ pending: {}, sessions: { [ID]: sessionRow() }, conversations: { [ID]: { _id: ID } }, currentSessionId: null } as any));
  afterEach(() => st()._clearDispatch(owner));

  it("a Make temporary answered 'kept' at revision 4 leaves the row the feed delivered at revision 6", async () => {
    useInboxStore.setState({ temporarySessions: {} } as any);
    let answer!: (v: unknown) => void;
    st()._setDispatch(appDispatch(() => new Promise((r) => { answer = r; })), { owner });
    const mark = st().markTemporary(ID);
    pushTemporary([row({ rev: 6 })]);
    answer({ phase: "permanent", ignored: true, reason: "kept", rev: 4 });
    await mark;
    expect(st().temporarySessions[ID]).toMatchObject({ phase: "active", rev: 6 });
  });

  it("a Delete now answered 'kept' at revision 4 leaves the row the feed delivered at revision 6", async () => {
    useInboxStore.setState({ temporarySessions: { [ID]: row({ rev: 2 }) } } as any);
    let answer!: (v: unknown) => void;
    st()._setDispatch(appDispatch(() => new Promise((r) => { answer = r; })), { owner });
    const del = st().deleteTemporaryNow(ID).catch(() => undefined);
    pushTemporary([row({ rev: 6 })]);
    answer({ status: "permanent", reason: "kept", rev: 4 });
    await del;
    // The answer did not put its older kept row over the newer one, whose revision the store holds, and the push that follows the
    // answer retires the Delete now's paint as it does for every answer.
    expect(st().temporarySessions[ID]?.phase).not.toBe("kept");
    pushTemporary([row({ rev: 6 })]);
    expect(st().temporarySessions[ID]).toMatchObject({ phase: "active", rev: 6 });
  });
});

describe("a Delete now the server refused because the window holds none of the end", () => {
  const owner = {};
  afterEach(() => st()._clearDispatch(owner));
  it("says so in words of its own, to the press that waits, and does not say a message came", async () => {
    useInboxStore.setState({ temporarySessions: { [ID]: row({ rev: 2 }) }, pending: {}, sessions: { [ID]: sessionRow() }, conversations: { [ID]: { _id: ID } }, currentSessionId: null } as any);
    st()._setDispatch(appDispatch(async () => ({ status: "changed", unloaded: true, rev: 2 })), { owner });
    await expect(settledDeleteNow(st() as any, ID)).rejects.toThrow(/latest messages haven't loaded/);
    expect(refusalWords({ status: "changed", unloaded: true })).not.toMatch(/new message/);
    expect(refusalWords({ status: "changed" })).toMatch(/changed since you looked/);
    // The paint is taken back, as for every refusal.
    expect(st().temporarySessions[ID]).toMatchObject({ phase: "active" });
    expect(hiddenAt()).toEqual({ session: null, conversation: null });
  });
});
