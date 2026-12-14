// What a follower's write ships to its host: edited fields of row keys, whole
// rows where the write set them, and the rows it added where it held none.
import { describe, expect, it } from "bun:test";
import { buildMutUpdates, createReplicationFollower } from "./replicationRuntime";
import type { ReplicationMessage } from "./replication";

const all = () => true;

describe("buildMutUpdates", () => {
  it("names the fields a write made with no lock (same-value edits) as unlocked, apart from locked ones (RC23)", () => {
    const state = { items: { a: { _id: "a", t: 1, u: 2 } } };
    const patches = [
      { op: "replace", path: ["items", "a", "t"], value: 1 },
      { op: "replace", path: ["items", "a", "u"], value: 2 },
    ] as any[];
    const [u] = buildMutUpdates(patches, state, all, all, {
      locks: [{ key: "items:a:u", storeKey: "items", recordId: "a", field: "u", value: 2, lock: "w.1" } as any],
      unlocked: [{ storeKey: "items", recordId: "a", field: "t" }],
    });
    expect(u!.fields).toEqual({ a: { t: 1, u: 2 } });
    expect(u!.locks).toEqual({ a: { u: "w.1" } });
    expect(u!.unlocked).toEqual({ a: ["t"] });
  });

  it("names the rows a write added whole (readds), not the ones it edited or replaced", () => {
    const state = { items: { a: { _id: "a", t: 1 }, b: { _id: "b", t: 2 }, c: { _id: "c", t: 3 } } };
    const patches = [
      { op: "add", path: ["items", "a"], value: state.items.a },
      { op: "replace", path: ["items", "b"], value: state.items.b },
      { op: "replace", path: ["items", "c", "t"], value: 3 },
    ] as any[];
    const [u] = buildMutUpdates(patches, state, all, all);
    expect(u!.readds).toEqual(["a"]);
    expect(u!.fields).toEqual({ c: { t: 3 } });
    expect((u!.upserts ?? []).map((r: any) => r._id).sort()).toEqual(["a", "b"]);
  });

  it("ships a key outside the row-key predicate as its whole value", () => {
    const state = { blob: { x: { _id: "x", t: 1 } } };
    const patches = [{ op: "replace", path: ["blob", "x", "t"], value: 1 }] as any[];
    const [u] = buildMutUpdates(patches, state, all, () => false);
    expect(u!.fields).toBeUndefined();
    expect(u!.readds).toBeUndefined();
    expect(u!.hasValue).toBe(true);
  });

  it("a follower ships muts by its isMutRowKey, not by isCollectionKey", () => {
    const posted: ReplicationMessage[] = [];
    const follower = createReplicationFollower({
      selfId: "f",
      channel: { post: (m) => void posted.push(m), onMessage: () => () => {} },
      replicatedKeys: ["blob"],
      isCollectionKey: () => true,
      isMutRowKey: () => false,
      applyUpdates: () => {},
      getState: () => ({}),
    });
    const state = { blob: { x: { _id: "x", t: 1 } } };
    follower.mutTee("edit", [{ op: "replace", path: ["blob", "x", "t"], value: 1 }] as any, state);
    follower.stop();
    const mut = posted.find((m) => m.type === "mut") as Extract<ReplicationMessage, { type: "mut" }>;
    expect(mut.updates[0]!.fields).toBeUndefined();
    expect(mut.updates[0]!.value).toEqual(state.blob);
  });
});
