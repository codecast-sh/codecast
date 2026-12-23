// The Codex profile a conversation has rides its pending messages to its owner's daemon, so a delivery
// to a session with no profile needs no second read of the conversation to know that.

import { describe, expect, test } from "bun:test";
import { collectDeliverableForOwner } from "./pendingMessages";

/** A fake ctx.db that answers the delivery indexes by the fields their ranges name. */
const deliverCtx = (rows: Array<Record<string, any>>, convs: Record<string, any>) => ({
  db: {
    async get(id: string) {
      return convs[id] ?? null;
    },
    query() {
      return {
        withIndex(_index: string, builder: (q: any) => unknown) {
          const eqs: Record<string, any> = {};
          const bounds: Array<(r: Record<string, any>) => boolean> = [];
          const q = {
            eq(field: string, value: any) { eqs[field] = value; return q; },
            lt(field: string, value: any) { bounds.push((r) => r[field] !== undefined && r[field] < value); return q; },
            gt(field: string, value: any) { bounds.push((r) => r[field] !== undefined && (value === undefined || r[field] > value)); return q; },
          };
          builder(q);
          const matching = () => rows.filter((r) => Object.entries(eqs).every(([f, v]) => r[f] === v) && bounds.every((b) => b(r)));
          return { async take(n: number) { return matching().slice(0, n); }, async first() { return matching()[0] ?? null; } };
        },
      };
    },
  },
});

describe("collectDeliverableForOwner stamps the conversation's Codex profile", () => {
  test("a profile with its model, or null for none, for the owner's daemon", async () => {
    const rows = [
      { _id: "m1", conversation_id: "cWork", from_user_id: "u1", owner_user_id: "u1", status: "pending" },
      { _id: "m2", conversation_id: "cPlain", from_user_id: "u1", owner_user_id: "u1", status: "pending" },
      { _id: "m3", conversation_id: "cTeam", from_user_id: "u2", owner_user_id: "u2", status: "pending" },
    ];
    const convs = {
      cWork: { _id: "cWork", user_id: "u1", agent_type: "codex", codex_profile: "work", codex_profile_model: "gpt-5.5-codex" },
      cPlain: { _id: "cPlain", user_id: "u1", agent_type: "codex" },
      cTeam: { _id: "cTeam", user_id: "u2", agent_type: "codex", codex_profile: "theirs" },
    };
    const out = await collectDeliverableForOwner(deliverCtx(rows, convs) as any, "u1" as any, "dev1");
    const byId = Object.fromEntries(out.map((r) => [r._id, r]));
    expect(byId.m1).toMatchObject({ conversation_codex_profile: "work", conversation_codex_profile_model: "gpt-5.5-codex" });
    // None is stamped as null, so a daemon can tell it from a server that predates the field (undefined).
    expect(byId.m2.conversation_codex_profile).toBeNull();
    expect(byId.m2.conversation_codex_profile_model).toBeNull();
    // Another user's conversation never reaches this owner's rows, so its profile does not either.
    expect(byId.m3).toBeUndefined();
    expect(JSON.stringify(out)).not.toContain("theirs");
  });

  test("an older row of the same conversation carries the same stamp", async () => {
    const rows = [
      // Queued by a teammate before the owner was stamped on rows: no index the poll scans reaches it, only the older-row read does.
      { _id: "old", _creationTime: 1, created_at: 1, conversation_id: "cWork", from_user_id: "u2", status: "pending" },
      { _id: "new", _creationTime: 2, created_at: 2, conversation_id: "cWork", from_user_id: "u1", owner_user_id: "u1", status: "pending", target_device_id: "dev1" },
    ];
    const convs = { cWork: { _id: "cWork", user_id: "u1", agent_type: "codex", codex_profile: "work" } };
    const out = await collectDeliverableForOwner(deliverCtx(rows, convs) as any, "u1" as any, "dev1");
    expect(out.map((r) => r._id)).toEqual(["old"]);
    expect(out[0]).toMatchObject({ conversation_codex_profile: "work", conversation_codex_profile_model: null });
  });

  test("a row with a stale owner reaches the previous runner's daemon without the new runner's profile", async () => {
    const rows = [
      // Queued while u1 ran the conversation: owner_user_id still says u1 after the conversation moved to u2.
      { _id: "m1", _creationTime: 1, created_at: 1, conversation_id: "cMoved", from_user_id: "u1", owner_user_id: "u1", status: "pending" },
    ];
    const convs = { cMoved: { _id: "cMoved", user_id: "u2", agent_type: "codex", codex_profile: "u2-work", codex_profile_model: "gpt-5.5-codex" } };
    const stale = await collectDeliverableForOwner(deliverCtx(rows, convs) as any, "u1" as any, "dev1");
    expect(stale.map((r) => r._id)).toEqual(["m1"]);
    expect(stale[0]).not.toHaveProperty("conversation_codex_profile");
    expect(stale[0]).not.toHaveProperty("conversation_codex_profile_model");
    expect(JSON.stringify(stale)).not.toContain("u2-work");
    // The runner's own daemon gets it.
    const runner = await collectDeliverableForOwner(deliverCtx([{ ...rows[0], owner_user_id: "u2", from_user_id: "u2" }], convs) as any, "u2" as any, "dev1");
    expect(runner[0]).toMatchObject({ conversation_codex_profile: "u2-work" });
  });
});
