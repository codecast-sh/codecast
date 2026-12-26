import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { shardify } from "@platform/engine";
import { useInboxStore } from "../inboxStore";
import { liveRowId } from "../liveArtifactsSlice";
import { _dropTwinRowForTests, _liveShadowStats, _setLiveShadowForTests, checkLiveShadow, withLiveShadow } from "../liveShadow";
import { applyElementsPayload, settleAfter } from "../../components/live/useLiveArtifact";

// With the shadow flag on, every liveElements write also lands on a sharded
// twin and is checked against the flat store. Real edits, feed answers, draft
// saves, drops and lock settles must all agree; a twin that lost a row must not.
const DOC = "k17shadowaaaaaaaaaaaaaaaaaaaaaaa";
const row = (key: string, fields: Record<string, any>, rev: number, layer = "main") => ({ doc_id: DOC, layer, key, kind: "sticky", fields, rev, by: "u:x", at: 1 });
const payload = (rows: any[], head: number) => ({ doc_id: DOC, title: "B", doc_type: "board", head, draft: null, rows, more: false, next: head });
const s = () => useInboxStore.getState() as any;

describe("liveElements shadow", () => {
  const owner = {};
  beforeEach(() => {
    useInboxStore.setState({ liveElements: {}, liveHeads: {}, pending: {} } as any);
    s()._setDispatch(async () => ({ rev: 2, keys: ["el_a"] }), { owner });
    _setLiveShadowForTests(true);
    s()._setIDBWrite(withLiveShadow(() => {}));
  });
  afterEach(() => {
    s()._clearDispatch(owner);
    s()._setIDBWrite(null);
    _setLiveShadowForTests(false);
  });

  it("agrees with the flat store through edits, feed answers, a draft save, drops and settles", async () => {
    applyElementsPayload(payload([row("el_a", { x: 0 }, 1), row("el_b", { x: 1 }, 1)], 1));
    s().applyLiveOps(DOC, "main", [{ k: "el_a", set: { x: 5 } }, { k: "el_c", put: { kind: "sticky", x: 2 } }]);
    s().livePaintHeld(DOC, "main", [{ k: "el_b", set: { x: 9 } }]);
    s().applyLiveOps(DOC, "draft", [{ k: "el_a", set: { x: 7 } }]);
    s().liveDraft(DOC, "save");
    applyElementsPayload(payload([row("el_a", { x: 7 }, 3), { ...row("el_b", {}, 3), dead: true }], 3));
    settleAfter(DOC, 3, [liveRowId(DOC, "main", "el_a"), liveRowId(DOC, "main", "el_c")], Date.now());
    s().dropRows("liveElements", [liveRowId(DOC, "draft", "el_a")]);
    await new Promise((r) => setTimeout(r, 20));

    const { checks, syncs, mismatches } = _liveShadowStats();
    expect(mismatches).toEqual([]);
    expect(checks).toBeGreaterThan(5);
    expect(syncs).toBeGreaterThan(0);
  });

  it("agrees on edits made after a feed answer ran through the sharded sync", async () => {
    applyElementsPayload(payload([row("el_a", { x: 0 }, 1), row("el_b", { x: 1 }, 1)], 1));
    applyElementsPayload(payload([row("el_a", { x: 0 }, 1), row("el_b", { x: 1 }, 1)], 1));
    expect(_liveShadowStats().syncs).toBeGreaterThan(0);
    s().applyLiveOps(DOC, "main", [{ k: "el_a", set: { x: 5 } }]);
    s().applyLiveOps(DOC, "main", [{ k: "el_b", del: true }]);
    await new Promise((r) => setTimeout(r, 20));
    expect(_liveShadowStats().mismatches.map((m) => m.what)).toEqual([]);
  });

  it("reports a twin that lost a row", () => {
    applyElementsPayload(payload([row("el_a", { x: 0 }, 1), row("el_b", { x: 1 }, 1)], 1));
    _dropTwinRowForTests(liveRowId(DOC, "main", "el_b"));
    s().applyLiveOps(DOC, "main", [{ k: "el_a", set: { x: 5 } }]);
    expect(_liveShadowStats().mismatches.map((m) => m.what)).toContain("row count 1 sharded vs 2 flat");
    expect(_liveShadowStats().mismatches[0]!.action).toBe("applyLiveOps");
  });

  it("stands down once the store itself is sharded", () => {
    const id = liveRowId(DOC, "main", "el_a");
    const state = { liveElements: shardify({ [id]: { _id: id, doc_id: DOC, layer: "main", key: "el_a", x: 1 } }), pending: {} };
    checkLiveShadow([{ op: "add", path: ["liveElements", id], value: {} }], state);
    expect(_liveShadowStats()).toEqual({ checks: 0, syncs: 0, mismatches: [] });
  });
});
