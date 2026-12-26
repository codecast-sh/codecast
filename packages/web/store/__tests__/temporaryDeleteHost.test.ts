import { afterEach, beforeEach, describe, expect, it, jest } from "bun:test";
import { useInboxStore } from "../inboxStore";
import { applyDispatchFailure } from "../../lib/dispatchBinding";
import { makeAppDispatch } from "../../lib/hostedKick";
import { setGestureChannelFactory } from "../gestureBridge";
import { setFollowerTee } from "../syncReplication";
import { DELETE_NOW_GIVE_UP_MS, forgetPresses, setDeleteNowFailureReporter, setDeleteNowRefusalReporter, settledDeleteNow } from "../temporaryDelete";
import { applyMutAsHost, recordingFollowerTee } from "./replicationTestKit";

// A follower window gives up on a Delete now and the answer comes late: whatever the answer is (a refusal, a transport failure, a final
// server error), the host, which holds the row and the hiding the follower painted, ends with the session on its clock again, however
// the settle and the host's copies of the follower's writes interleave.
const ID = "k17temporaryconversationid000000";
const st = () => useInboxStore.getState() as any;
const row = (o: any = {}) => ({ _id: ID, conversation_id: ID, phase: "active", created_at: 1000, rev: 1, ...o });
const sessionRow = (o: any = {}) => ({ _id: ID, session_id: ID, title: "One-off", agent_type: "claude_code", updated_at: 2000, ...o });
const baseline = () => useInboxStore.setState({ temporarySessions: { [ID]: row() }, pending: {}, sessions: { [ID]: sessionRow() }, conversations: { [ID]: { _id: ID } }, lastDispatchFailure: null } as any);
const push = () => { st().syncTable("sessions", [sessionRow({ temporary_expired_at: null })]); st().syncTable("conversations", [{ _id: ID, temporary_expired_at: null }]); st().syncTable("temporarySessions", [row()]); };
const view = () => ({ phase: st().temporarySessions[ID]?.phase, hid: st().sessions[ID]?.temporary_expired_at ?? null });
const owner = {};
const tick = async () => { for (let i = 0; i < 30; i++) await Promise.resolve(); };
const ANSWERS: Array<[string, (a: { ok: (v: unknown) => void; fail: (e: unknown) => void }) => void]> = [
  ["a late stale", (a) => a.ok({ status: "stale", rev: 1 })],
  ["a late busy", (a) => a.ok({ status: "busy" })],
  ["a transport failure", (a) => a.fail(new Error("Network connection lost"))],
  ["a final server error", (a) => a.fail(new Error("[CONVEX M(dispatch:dispatch)] Server Error Uncaught Error: Not a temporary session of yours"))],
];

describe("a follower that gave up on Delete now", () => {
  let answer!: { ok: (v: unknown) => void; fail: (e: unknown) => void };
  beforeEach(() => {
    baseline(); forgetPresses(); jest.useFakeTimers();
    setDeleteNowRefusalReporter(() => {}); setDeleteNowFailureReporter(() => {});
    st()._setDispatch(makeAppDispatch(async () => new Promise((ok, fail) => { answer = { ok, fail }; }), async () => {}), { owner });
    st()._setDispatchError(applyDispatchFailure);
  });
  afterEach(() => { jest.useRealTimers(); st()._clearDispatch(owner); setDeleteNowRefusalReporter(null); setDeleteNowFailureReporter(null); });

  for (const [name, deliver] of ANSWERS) {
    for (const order of ["after every write", "between the writes"] as const) {
      it(`${name}, settled ${order}: the host ends on its clock`, async () => {
        const muts: any[] = []; const gestures: any[] = [];
        setGestureChannelFactory(() => ({ postMessage: (d: any) => gestures.push(structuredClone(d)), addEventListener() {}, removeEventListener() {}, close() {} }) as any);
        setFollowerTee(st(), recordingFollowerTee(muts));
        const p = settledDeleteNow(st(), ID).catch(() => 0); await tick();
        jest.advanceTimersByTime(DELETE_NOW_GIVE_UP_MS + 5); await p; await tick();
        const atGiveUp = muts.length;
        deliver(answer); await tick(); jest.runOnlyPendingTimers(); await tick();
        setFollowerTee(st(), null); setGestureChannelFactory(null); st()._clearDispatch(owner);
        // The host: its own copy of the session, then what the follower wrote and said.
        baseline();
        const writes = muts.filter((x) => x.type === "mut");
        expect(writes.length).toBeGreaterThan(0);
        const settle = () => { for (const g of gestures) if (g.kind === "settle") st().applyGestureBridge(g); };
        if (order === "after every write") { writes.forEach((m) => applyMutAsHost(m.updates)); settle(); }
        else { writes.slice(0, Math.max(1, atGiveUp)).forEach((m) => applyMutAsHost(m.updates)); settle(); writes.slice(Math.max(1, atGiveUp)).forEach((m) => applyMutAsHost(m.updates)); }
        expect(view().hid).toBeNull();
        push();
        expect(view()).toEqual({ phase: "active", hid: null });
      });
    }
  }
});
