// The `cast claude` wrapper of releases up to 1.1.769 took whichever transcript changed next for its own session's and
// told the server so. These are its calls, in its order; it catches every refusal and goes on (ct-120169).
import { describe, expect, test } from "bun:test";
import { api } from "./_generated/api";
import { hashToken } from "./apiTokens";
import { convOf, setup, temporary, HOUR, type World } from "./temporarySessions.testkit";

async function world() {
  const w = await setup();
  const api_token = "7".repeat(64);
  await w.t.run(async (ctx: any) => ctx.db.insert("api_tokens", { user_id: w.me, token_hash: await hashToken(api_token), name: "cli", created_at: 1, last_used_at: 1 }));
  /** A session the daemon runs: its conversation, and its registration. */
  const session = async (id: string) => {
    const conv = await temporary(w, HOUR, { session_id: id });
    await w.t.mutation(api.managedSessions.registerManagedSession, { api_token, session_id: id, pid: 1, conversation_id: conv } as any);
    return conv;
  };
  const wrapper = (id: string) => {
    let active = id;
    return {
      start: () => w.t.mutation(api.managedSessions.registerManagedSession, { api_token, session_id: id, pid: 2 } as any),
      /** A transcript named `seen` changed somewhere on the machine. */
      async sees(seen: string) {
        if (seen !== id && active === id) {
          try { await w.t.mutation(api.managedSessions.updateManagedSessionId, { api_token, old_session_id: id, new_session_id: seen } as any); active = seen; } catch {}
        }
        try {
          const found: any = await w.t.query(api.managedSessions.getConversationBySessionId, { api_token, claude_session_id: seen } as any);
          if (found) await w.t.mutation(api.managedSessions.updateSessionConversation, { api_token, session_id: active, conversation_id: found.conversation_id } as any);
        } catch {}
      },
    };
  };
  return { w, api_token, session, wrapper };
}
const registered = async (w: World) => {
  const rows: any[] = await w.t.run((ctx: any) => ctx.db.query("managed_sessions").collect());
  return Object.fromEntries(rows.map((r) => [r.session_id, r.conversation_id ?? null]));
};

describe("a wrapper that takes strangers' transcripts for its own", () => {
  test("two running strangers keep their ids and their registrations", async () => {
    const { w, session, wrapper } = await world();
    const [a, b] = [await session("sess-a"), await session("sess-b")];
    const guess = wrapper("made-up");
    await guess.start();
    await guess.sees("sess-a");
    await guess.sees("sess-b");
    expect([(await convOf(w.t, a)).session_id, (await convOf(w.t, b)).session_id]).toEqual(["sess-a", "sess-b"]);
    expect(await registered(w)).toEqual({ "sess-a": a, "sess-b": b, "made-up": null });
  });

  test("one that took a new stranger's id does not hand it to the next stranger's conversation", async () => {
    const { w, session, wrapper } = await world();
    const b = await session("sess-b");
    const guess = wrapper("made-up");
    await guess.start();
    await guess.sees("sess-new");
    await guess.sees("sess-b");
    expect((await convOf(w.t, b)).session_id).toBe("sess-b");
    expect(await registered(w)).toEqual({ "sess-b": b, "sess-new": null });
  });

  test("one that resumed a session does not give its conversation a new stranger's id", async () => {
    const { w, session, wrapper } = await world();
    const own = await session("sess-own");
    const guess = wrapper("sess-own");
    await guess.start();
    await guess.sees("sess-new");
    expect((await convOf(w.t, own)).session_id).toBe("sess-own");
    expect(await registered(w)).toEqual({ "sess-own": own });
  });

  test("its own session still links, and replaces an earlier registration of the same conversation", async () => {
    const { w, api_token, session } = await world();
    const own = await session("sess-own");
    await w.t.run((ctx: any) => ctx.db.insert("managed_sessions", { session_id: "earlier", conversation_id: own, user_id: w.me, pid: 3, started_at: 1, last_heartbeat: 1 }));
    await w.t.mutation(api.managedSessions.updateSessionConversation, { api_token, session_id: "sess-own", conversation_id: own } as any);
    expect(await registered(w)).toEqual({ "sess-own": own });
  });
});
