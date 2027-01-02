import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { useInboxStore } from "../inboxStore";
import { setFollowerTee } from "../syncReplication";
import { applyDispatchFailure } from "../../lib/dispatchBinding";
import { applyMutAsHost, recordingFollowerTee } from "./replicationTestKit";

// A follower window's paint of a shepherd write reaches its host as a mut. When the server refuses the write, the row the
// window puts back must reach the host the same way, or the host (and every other window, and the disk) keeps the paint
// and nothing ever corrects it: the server's answer for the task did not change, so no push comes.
const s = () => useInboxStore.getState();
const row = () => ({ _id: "t1", task_id: "t1", enabled: true, mine: true, state: "idle", waiting: 0, per_hour: 6, session: { id: "c1" }, kept: [{ who: "mia", where: "linear", what: "comment", why: "unnamed", comment_id: "k1" }] }) as any;

describe("a refused shepherd write in a follower window", () => {
  const owner = {};
  beforeEach(() => {
    useInboxStore.setState({ pending: {}, lastDispatchFailure: null } as any);
    s()._setDispatch(async (action: string) => { if (action !== "restoreTaskShepherd") throw new Error("Uncaught Error: refused"); return null; }, { owner });
    s()._setDispatchError(applyDispatchFailure);
  });
  afterEach(() => { s()._clearDispatch(owner); s()._setDispatchError(() => {}); });

  const cases: Array<[string, () => Promise<unknown>]> = [
    ["a press on a kept comment", () => s().tellTaskShepherd("t1", { comment_id: "k1" })],
    ["turning it off", () => s().setTaskShepherd("t1", undefined, false)],
    ["moving it to another session", () => s().setTaskShepherd("t1", "c2", true, { title: "Second" })],
  ];
  for (const [name, run] of cases) {
    it(`puts the host's row back after ${name}`, async () => {
      useInboxStore.setState({ taskShepherds: { t1: row() } } as any);
      const muts: any[] = [];
      setFollowerTee(s(), recordingFollowerTee(muts));
      try {
        const before = s().taskShepherds.t1;
        await run().catch(() => {});
        s().restoreTaskShepherd("t1", before);
      } finally {
        setFollowerTee(s(), null);
      }
      expect(s().taskShepherds.t1).toEqual(row());
      // The host, starting from the row as it was, applies what the follower told it.
      useInboxStore.setState({ taskShepherds: { t1: row() }, pending: {} } as any);
      for (const m of muts) applyMutAsHost(m.updates);
      expect(s().taskShepherds.t1).toEqual(row());
    });
  }
});
