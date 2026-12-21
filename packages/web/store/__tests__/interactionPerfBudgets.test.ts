import { describe, expect, test } from "bun:test";
import { useInboxStore } from "../inboxStore";
import { applySyncRecord } from "../syncProtocol";
import {
  channelMessagesSig,
  channelReactionsSig,
  channelThreadSummariesSig,
  threadMessagesSig,
  threadReactionsSig,
} from "../chatWakeSigs";

describe("interaction performance invariants", () => {
  test("setCommentRailWidth and clearKnock no-ops emit zero store notifications", () => {
    const st = useInboxStore.getState();
    st.setCommentRailWidth("conv_noop", 0);
    let writes = 0;
    const unsub = useInboxStore.subscribe(() => { writes++; });
    try {
      st.setCommentRailWidth("conv_noop", 0);
      st.clearKnock("room_absent");
      expect(writes).toBe(0);

      st.setCommentRailWidth("conv_noop", 320);
      expect(writes).toBe(1);
      st.setCommentRailWidth("conv_noop", 320);
      expect(writes).toBe(1);
      st.setCommentRailWidth("conv_noop", 0);
      expect(writes).toBe(2);
      st.setCommentRailWidth("conv_noop", 0);
      expect(writes).toBe(2);
    } finally {
      unsub();
    }
  });

  test("applySyncRecord reuses pending reference when no lock targets (table, id)", () => {
    const pending: Record<string, any> = {};
    for (let i = 0; i < 500; i++) {
      pending[`sessions:other_${i}`] = { type: "exclude", at: 1000 + i };
    }
    pending["tasks:t_other:status"] = { type: "field", value: "done", at: 2000 };
    const incoming = { _id: "t_target", title: "Hello", status: "todo", updated_at: 100 };

    const res = applySyncRecord("tasks", "t_target", incoming, pending);
    expect(res.record).toBe(incoming);
    expect(res.pending).toBe(pending);

    // A matching field lock still protects the incoming row and clones pending.
    const protectedRes = applySyncRecord("tasks", "t_other", { _id: "t_other", status: "todo" }, pending);
    expect(protectedRes.record.status).toBe("done");
    expect(protectedRes.pending).not.toBe(pending);
  });

  test("applySyncRecordRow no-op echo does not trigger a store notification", () => {
    const id = "t_sync_noop_1";
    const row = { _id: id, short_id: "ct-99999", title: "Same", status: "todo", updated_at: 1234 };
    useInboxStore.getState().syncRecord("tasks", id, row);

    let writes = 0;
    const unsub = useInboxStore.subscribe(() => { writes++; });
    try {
      useInboxStore.getState().syncRecord("tasks", id, { ...row });
      expect(writes).toBe(0);
    } finally {
      unsub();
    }
  });

  test("chat wake signatures ignore activity in other channels and closed threads", () => {
    const m1 = { _id: "m1", channel_id: "chA", user_id: "u1", content: "hi", created_at: 1 } as any;
    const m2 = { _id: "m2", channel_id: "chB", user_id: "u2", content: "bg", created_at: 2 } as any;
    const msgsBefore = { m1 };
    const msgsAfter = { m1, m2 };

    expect(channelMessagesSig(msgsAfter, "chA")).toBe(channelMessagesSig(msgsBefore, "chA"));
    expect(channelMessagesSig(msgsAfter, "chB")).not.toBe(channelMessagesSig(msgsBefore, "chB"));

    const r1 = { _id: "r1", message_id: "m2", user_id: "u1", emoji: "🔥" } as any;
    expect(channelReactionsSig({ r1 }, msgsAfter, "chA")).toBe(channelReactionsSig({}, msgsAfter, "chA"));
    expect(channelReactionsSig({ r1 }, msgsAfter, "chB")).not.toBe(channelReactionsSig({}, msgsAfter, "chB"));

    const sumBefore = {};
    const sumAfter = { m2: { _id: "m2", root_id: "m2", reply_count: 1, last_reply_at: 10, reply_user_ids: ["u1"] } };
    expect(channelThreadSummariesSig(sumAfter, msgsAfter, "chA")).toBe(channelThreadSummariesSig(sumBefore, msgsAfter, "chA"));
    expect(channelThreadSummariesSig(sumAfter, msgsAfter, "chB")).not.toBe(channelThreadSummariesSig(sumBefore, msgsAfter, "chB"));

    // Closed thread panel (rootId undefined) stays empty across all mutations.
    expect(threadMessagesSig(msgsAfter, undefined)).toBe("");
    expect(threadReactionsSig({ r1 }, msgsAfter, undefined)).toBe("");
  });
});
