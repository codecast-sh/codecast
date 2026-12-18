import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { useInboxStore } from "../inboxStore";
import { S1, S2, focus, resetChipStore, seedChipStore, withFilter } from "./workbenchChipFixtures";

describe("focus eviction over frozen committed state", () => {
  beforeEach(seedChipStore);
  afterEach(resetChipStore);

  // Committed state is frozen whole: the store freezes synced rows, and a
  // layout applied from a saved view is a frozen row. The action's draft is
  // wrapped by the engine's same-value watcher, whose get traps returned a
  // wrapper for a frozen object's fields, breaking the Proxy invariant inside
  // computeVisualOrder's current(draft) (ct-113698, prod applyWorkbench →
  // evictFocusOutsideOrderInDraft → computeVisualOrder → current(draft)).
  it("evicts the same way when the workspace, saved layout and session rows are frozen", () => {
    const deepFreeze = <T,>(v: T): T => {
      if (v !== null && typeof v === "object" && !Object.isFrozen(v)) {
        for (const k of Object.keys(v)) deepFreeze((v as any)[k]);
        Object.freeze(v);
      }
      return v;
    };
    const st = useInboxStore.getState();
    useInboxStore.setState({
      sessions: deepFreeze({ ...st.sessions }),
      buckets: deepFreeze({ ...st.buckets }),
      bucketAssignments: deepFreeze({ ...st.bucketAssignments }),
      workspace: deepFreeze(structuredClone(st.workspace)),
      clientState: deepFreeze({ ui: { nav_sections: { projects: true } } }),
    } as any);
    focus({ currentSessionId: S1 });
    expect(() => useInboxStore.getState().applyWorkbench(deepFreeze(withFilter({ bucket: { id: "mine", name: "triage" } })), undefined, "/inbox")).not.toThrow();
    expect(useInboxStore.getState().currentSessionId).toBe(S2);
  });
});
