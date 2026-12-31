import { describe, expect, test } from "bun:test";
import { performSessionSend, sendStatusFor } from "./pendingMessages";
import { findOwnableConversation } from "./lib/sessionTell";
import { world } from "./sendWorld.testkit";

// A short id is 7 characters and collides often. Resolving to the newest match
// sent 117 workers' reports meant for the Marketplaces lead (a weeks-old
// standing session) to a newer reviewer sharing its prefix (week of 2026-11-17).
describe("a short id shared by several sessions", () => {
  async function twins() {
    const w = world({ now: Date.now() });
    w.tables.conversations.push(
      { _id: "convLead", user_id: "uAlice", short_id: "jxtwin0", session_id: "sess-lead", is_private: true, status: "active" },
      { _id: "convWorker", user_id: "uAlice", short_id: "jxworkr", session_id: "sess-worker", is_private: true, status: "active", spawned_by_conversation_id: "convLead" },
      { _id: "convPen", user_id: "uAlice", short_id: "jxpenpl", session_id: "sess-pen", is_private: true, status: "active" },
      { _id: "convTwin", user_id: "uAlice", short_id: "jxtwin0", session_id: "sess-twin", is_private: true, status: "active" },
    );
    return w;
  }

  test("a worker's report reaches its own lead, not a newer session with the same short id", async () => {
    const { ctx, tables } = await twins();
    await performSessionSend(ctx as any, "uAlice" as any, { to: "jxtwin0", from: "jxworkr", body: "done" });
    expect(tables.pending_messages[0].conversation_id).toBe("convLead");
  });

  test("a lead reaches its own worker over a newer twin", async () => {
    const { ctx, tables } = await twins();
    tables.conversations.push({ _id: "convWorker2", user_id: "uAlice", short_id: "jxworkr", session_id: "sess-w2", is_private: true, status: "active" });
    // jxtwin0 as a sender is itself shared by two of Alice's sessions, so name the lead in full.
    await performSessionSend(ctx as any, "uAlice" as any, { to: "jxworkr", from: "convLead", body: "next" });
    expect(tables.pending_messages[0].conversation_id).toBe("convWorker");
  });

  test("a reply reaches the session that wrote to the sender", async () => {
    const { ctx, tables } = await twins();
    tables.pending_messages.push({ _id: "pm0", conversation_id: "convPen", from_conversation_id: "convLead", content: "<session-message from=\"jxtwin0\">hi</session-message>", status: "delivered", created_at: 1 });
    await performSessionSend(ctx as any, "uAlice" as any, { to: "jxtwin0", from: "jxpenpl", body: "answer" });
    expect(tables.pending_messages.at(-1)!.conversation_id).toBe("convLead");
  });

  // jx73fq8 (2026-12-24): a message for the Release Captain went to a newer
  // triage session, and the sender became that session's owner.
  test("with nothing to tell two teammates' sessions apart the send is refused, naming both, and claims neither", async () => {
    const { ctx, tables } = await twins();
    tables.conversations.push(
      { _id: "jxcapt01aaaa", user_id: "uBob", team_id: "tA", short_id: "jxcapt0", session_id: "sess-capt", is_private: false, status: "active", title: "Release Captain" },
      { _id: "jxcapt0naaaa", user_id: "uBob", team_id: "tA", short_id: "jxcapt0", session_id: "sess-triage", is_private: false, status: "active", title: "Triage" },
    );
    const owners = (tables.session_owners ?? []).length;
    const send = (to: string) => performSessionSend(ctx as any, "uAlice" as any, { to, from: "jxpenpl", body: "hello" });
    await expect(send("jxcapt0")).rejects.toThrow("Not sent. jxcapt0 names 2 sessions you can message: jxcapt0n (Triage), jxcapt01 (Release Captain).");
    await expect(sendStatusFor(ctx as any, "uAlice" as any, { to: "jxcapt0", from: "jxpenpl" })).rejects.toThrow(/^jxcapt0 names 2 sessions/);
    expect(tables.pending_messages).toHaveLength(0);
    expect((tables.session_owners ?? []).length).toBe(owners);
    const sent = await send("jxcapt01");
    expect(tables.pending_messages.at(-1)!.conversation_id).toBe("jxcapt01aaaa");
    expect(sent.to_short_id).toBe("jxcapt01");
  });

  test("two of your own sessions that share a short id are refused too, unless one has ended", async () => {
    const { ctx, tables } = await twins();
    await expect(performSessionSend(ctx as any, "uAlice" as any, { to: "jxtwin0", from: "jxpenpl", body: "hello" })).rejects.toThrow(/names 2 sessions/);
    tables.conversations.find((c) => c._id === "convTwin")!.ended_at = 1;
    await performSessionSend(ctx as any, "uAlice" as any, { to: "jxtwin0", from: "jxpenpl", body: "hello" });
    expect(tables.pending_messages.map((r) => r.conversation_id)).toEqual(["convLead"]);
  });

  describe("one of the two was killed", () => {
    async function killedTwin() {
      const w = await twins();
      w.tables.conversations.push(
        { _id: "jxkill01aaaa", user_id: "uAlice", short_id: "jxkill0", session_id: "sess-k1", is_private: true, status: "active", title: "Live" },
        { _id: "jxkill0naaaa", user_id: "uAlice", short_id: "jxkill0", session_id: "sess-k2", is_private: true, status: "active", title: "Old", inbox_killed_at: 1 },
      );
      const send = (to: string, wake: boolean) => performSessionSend(w.ctx as any, "uAlice" as any, { to, from: "jxpenpl", body: "hello", wake });
      return { ...w, send };
    }

    test("the live one takes the send, and --status reads the same session", async () => {
      const { ctx, tables, send } = await killedTwin();
      expect((await send("jxkill0", false)).to_short_id).toBe("jxkill01");
      expect(tables.pending_messages.map((r) => r.conversation_id)).toEqual(["jxkill01aaaa"]);
      expect((await sendStatusFor(ctx as any, "uAlice" as any, { to: "jxkill0", from: "jxpenpl" })).sends).toHaveLength(1);
    });

    test("--wake may mean either, so it is refused and the list says which is killed", async () => {
      const { send } = await killedTwin();
      await expect(send("jxkill0", true)).rejects.toThrow("jxkill0n (Old, killed), jxkill01 (Live).");
    });

    test("the killed refusal names it by the ref that opens it", async () => {
      const { send } = await killedTwin();
      await expect(send("jxkill0n", false)).rejects.toThrow(/^Not sent\. jxkill0n was killed.*cast read jxkill0n, cast diff jxkill0n\.$/);
    });

    // The twin can appear after the first message, whose header then carries the bare short id.
    for (const [whose, owner] of [["your own", "uAlice"], ["a teammate's", "uBob"]] as const) {
      test(`a reply to a killed session that wrote to the sender never goes to ${whose} live stranger`, async () => {
        const { tables, send } = await killedTwin();
        Object.assign(tables.conversations.find((c) => c._id === "jxkill01aaaa")!, { user_id: owner, team_id: "tA", is_private: false });
        tables.pending_messages.push({ _id: "pm0", conversation_id: "convPen", from_conversation_id: "jxkill0naaaa", content: "hi", status: "delivered", created_at: 1 });
        await expect(send("jxkill0", false)).rejects.toThrow(/jxkill0n was killed/);
        expect(tables.pending_messages).toHaveLength(1);
      });
    }

    test("the sender's own killed lead is still who it means, not a live stranger", async () => {
      const { ctx, tables } = await killedTwin();
      tables.conversations.push({ _id: "convOrphan", user_id: "uAlice", short_id: "jxorphn", session_id: "sess-o", is_private: true, status: "active", spawned_by_conversation_id: "jxkill0naaaa" });
      await expect(performSessionSend(ctx as any, "uAlice" as any, { to: "jxkill0", from: "jxorphn", body: "done", wake: false })).rejects.toThrow(/jxkill0n was killed/);
    });
  });

  test("an ended session is named by the ref that opens it", async () => {
    const { ctx, tables } = await twins();
    tables.conversations.push(
      { _id: "jxended1aaaa", user_id: "uAlice", short_id: "jxended", session_id: "sess-e1", is_private: true, status: "active", ended_at: 1 },
      { _id: "jxended2aaaa", user_id: "uAlice", short_id: "jxended", session_id: "sess-e2", is_private: true, status: "active" },
    );
    await expect(performSessionSend(ctx as any, "uAlice" as any, { to: "jxended1", from: "jxpenpl", body: "x" })).rejects.toThrow("Session jxended1 has ended");
  });

  test("a twin the sender cannot message neither blocks the send nor is named", async () => {
    const { ctx, tables } = await twins();
    tables.conversations.push({ _id: "convBobPrivate", user_id: "uBob", short_id: "jxpenpl", session_id: "sess-bp", is_private: true, status: "active", title: "secret" });
    await performSessionSend(ctx as any, "uAlice" as any, { to: "jxpenpl", from: "jxworkr", body: "hello" });
    expect(tables.pending_messages.at(-1)!.conversation_id).toBe("convPen");
  });

  // jx7fw61 (2026-11-30): Samvit's session and a newer one of Jason's shared
  // the short id, and a move notice with no relation to either woke Jason's.
  test("with no relation to the sender, your own session wins over a newer teammate's", async () => {
    const { ctx, tables } = await twins();
    tables.conversations.find((c) => c._id === "convLead")!.ended_at = 1; // one live session of Alice's own
    tables.conversations.push({ _id: "convBobTwin", user_id: "uBob", team_id: "tA", short_id: "jxtwin0", session_id: "sess-bobtwin", is_private: false, status: "active" });
    const sent = await performSessionSend(ctx as any, "uAlice" as any, { to: "jxtwin0", from: "jxpenpl", body: "hello" });
    await performSessionSend(ctx as any, "uAlice" as any, { to: "jxtwin0", body: "hello" });
    expect(tables.pending_messages.map((r) => r.conversation_id)).toEqual(["convTwin", "convTwin"]);
    expect(sent.cross_user).toBe(false);
  });

  // jx7fw61 again (2026-12-01): Jason's session wrote back to say the notice
  // was misrouted, and that reply kept the bare prefix on it.
  test("a teammate's twin that wrote to the sender does not outrank your own; its longer prefix still reaches it", async () => {
    const { ctx, tables } = await twins();
    tables.conversations.find((c) => c._id === "convLead")!.ended_at = 1; // one live session of Alice's own
    tables.conversations.push({ _id: "convBobTwin", user_id: "uBob", team_id: "tA", short_id: "jxtwin0", session_id: "sess-bobtwin", is_private: false, status: "active" });
    tables.pending_messages.push({ _id: "pm0", conversation_id: "convPen", from_conversation_id: "convBobTwin", content: "<session-message from=\"jxtwin0\">hi</session-message>", status: "delivered", created_at: 1 });
    await performSessionSend(ctx as any, "uAlice" as any, { to: "jxtwin0", from: "jxpenpl", body: "answer" });
    expect(tables.pending_messages.at(-1)!.conversation_id).toBe("convTwin");
    await performSessionSend(ctx as any, "uAlice" as any, { to: "convBobTwin", from: "jxpenpl", body: "answer" });
    expect(tables.pending_messages.at(-1)!.conversation_id).toBe("convBobTwin");
  });

  // Ids as Convex mints them: two sessions whose ids share their first 7 characters.
  test("a reply by the header's ref reaches the teammate's session that wrote, though you run its short-id twin", async () => {
    const { ctx, tables } = await twins();
    tables.conversations.push(
      { _id: "jxshare0aaaa", user_id: "uAlice", short_id: "jxshare", session_id: "sess-a-twin", is_private: true, status: "active" },
      { _id: "jxshare0bbbb", user_id: "uBob", team_id: "tA", short_id: "jxshare", session_id: "sess-b-twin", is_private: false, status: "active" },
      { _id: "convAlicePen", user_id: "uAlice", team_id: "tA", short_id: "jxapen0", session_id: "sess-apen", is_private: false, status: "active" },
    );
    await performSessionSend(ctx as any, "uBob" as any, { to: "jxapen0", from: "jxshare0bbbb", body: "can you look?" });
    const header = tables.pending_messages.at(-1)!.content as string;
    expect(header).toContain('<session-message from="jxshare0b"');
    await performSessionSend(ctx as any, "uAlice" as any, { to: "jxshare0b", from: "jxapen0", body: "on it" });
    expect(tables.pending_messages.at(-1)!.conversation_id).toBe("jxshare0bbbb");
    await performSessionSend(ctx as any, "uAlice" as any, { to: "jxshare", from: "jxapen0", body: "mine" });
    expect(tables.pending_messages.at(-1)!.conversation_id).toBe("jxshare0aaaa");
  });

  test("a sender whose short id nothing shares is named by its short id", async () => {
    const { ctx, tables } = await twins();
    await performSessionSend(ctx as any, "uAlice" as any, { to: "convLead", from: "jxpenpl", body: "hi" });
    expect(tables.pending_messages.at(-1)!.content).toContain('<session-message from="jxpenpl"');
  });

  test("a teammate's session that wrote to the sender wins over another teammate's newer twin", async () => {
    const { ctx, tables } = await twins();
    tables.conversations.push(
      { _id: "convBobOld", user_id: "uBob", team_id: "tA", short_id: "jxbobtw", session_id: "sess-bobold", is_private: false, status: "active" },
      { _id: "convBobNew", user_id: "uBob", team_id: "tA", short_id: "jxbobtw", session_id: "sess-bobnew", is_private: false, status: "active" },
    );
    tables.pending_messages.push({ _id: "pm0", conversation_id: "convPen", from_conversation_id: "convBobOld", content: "<session-message from=\"jxbobtw\">hi</session-message>", status: "delivered", created_at: 1 });
    await performSessionSend(ctx as any, "uAlice" as any, { to: "jxbobtw", from: "jxpenpl", body: "answer" });
    expect(tables.pending_messages.at(-1)!.conversation_id).toBe("convBobOld");
  });

  test("cast own resolves a shared short id to your own session over a newer teammate's", async () => {
    const { ctx, tables } = await twins();
    tables.conversations.push({ _id: "convBobTwin", user_id: "uBob", team_id: "tA", short_id: "jxtwin0", session_id: "sess-bobtwin", is_private: false, status: "active" });
    expect((await findOwnableConversation(ctx as any, "uAlice" as any, "jxtwin0"))._id).toBe("convTwin");
    expect((await findOwnableConversation(ctx as any, "uBob" as any, "jxtwin0"))._id).toBe("convBobTwin");
  });

  test("cast send --status reads the same session a send reaches", async () => {
    const { ctx } = await twins();
    await performSessionSend(ctx as any, "uAlice" as any, { to: "jxtwin0", from: "jxworkr", body: "done" });
    const status = await sendStatusFor(ctx as any, "uAlice" as any, { to: "jxtwin0", from: "jxworkr" });
    expect(status.sends.length).toBe(1);
  });
});
