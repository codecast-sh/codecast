// POST /cli/imsg/event end to end: the caller's token picks the owner, a
// message two Macs both post fires once, codecast's own Linq line never fires,
// from:/chat: narrow the `imessage` trigger, and a run whose session is not
// private to the owner gets the redacted ref (sd-5121).
import { describe, expect, setDefaultTimeout, test } from "bun:test";
import { convexTest } from "convex-test";
import schema from "./schema";
import { allModules } from "./testModules.testkit";
import { IMSG_EVENT_PATH, REDACTED_IMSG_REF, imsgReadCommand, parseImsgEnvelope } from "./imsgEvents";
import { hashToken } from "./apiTokens";

setDefaultTimeout(120_000);

const ASH_TOKEN = "cc_test_ash_token_imsg";
const SAM_TOKEN = "cc_test_sam_token_imsg";

const envelope = (over: Record<string, unknown> = {}) => ({
  message_guid: "8E1C4A50-0000-4000-8000-000000000001",
  chat_id: 10,
  chat_guid: "iMessage;-;+15551230001",
  is_group: false,
  from: "(555) 123-0001",
  at: Date.UTC(2026, 11, 5, 12),
  ...over,
});

async function setup() {
  const t = convexTest(schema, allModules);
  const ids = await t.run(async (ctx) => {
    const ash = await ctx.db.insert("users", { name: "Ash", email: "ash@example.dev" } as any);
    const sam = await ctx.db.insert("users", { name: "Sam", email: "sam@example.dev" } as any);
    const team = await ctx.db.insert("teams", { name: "Team", invite_code: "TEAM1234", created_at: 1 } as any);
    await ctx.db.insert("team_memberships", { user_id: ash, team_id: team, role: "member", joined_at: 1, visibility: "full" } as any);
    for (const [user, token] of [[ash, ASH_TOKEN], [sam, SAM_TOKEN]] as const) {
      await ctx.db.insert("api_tokens", { user_id: user, token_hash: await hashToken(token), name: "cli", created_at: 1, last_used_at: 1 } as any);
    }
    await ctx.db.insert("linq_lines", { phone_number: "+15550009999", reputation_state: "HEALTHY", active: true, created_at: 1, updated_at: 1 } as any);
    const conversation = (fields: Record<string, unknown>) =>
      ctx.db.insert("conversations", {
        user_id: ash,
        session_id: `s-${Math.random()}`,
        agent_type: "claude_code",
        started_at: 10,
        updated_at: 10,
        message_count: 0,
        status: "active",
        ...fields,
      } as any);
    const privateConv = await conversation({ is_private: true });
    const teamConv = await conversation({ is_private: false, team_id: team });
    return { ash, sam, privateConv, teamConv };
  });
  return { t, ...ids };
}

type Setup = Awaited<ReturnType<typeof setup>>;

async function trigger(s: Setup, filter: Record<string, unknown>, fields: Record<string, unknown> = {}) {
  return await s.t.run(async (ctx) =>
    ctx.db.insert("agent_tasks", {
      user_id: s.ash,
      title: "texts",
      prompt: "Answer it",
      status: "scheduled",
      schedule_type: "event",
      event_filter: { event_type: "imessage", ...filter },
      retry_count: 0,
      run_count: 0,
      created_at: 1,
      mode: "apply",
      ...fields,
    } as any),
  );
}

async function post(s: Setup, body: Record<string, unknown>, token = ASH_TOKEN) {
  const res = await s.t.fetch(IMSG_EVENT_PATH, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ api_token: token, ...body }),
  });
  await new Promise((resolve) => setTimeout(resolve, 0));
  await s.t.finishInProgressScheduledFunctions();
  return (await res.json()) as any;
}

const pending = (s: Setup, id: any) => s.t.run(async (ctx) => ((await ctx.db.get(id)) as any)?.pending_events ?? []);

describe("parseImsgEnvelope", () => {
  test("canonicalizes the sender and drops any field it does not know, a body included", () => {
    const parsed = parseImsgEnvelope({ ...envelope({ from: "Bob@Example.COM" }), text: "secret", attachments: ["a.heic"] });
    expect(parsed).toEqual({ ...envelope({ from: "bob@example.com" }) } as any);
    expect(JSON.stringify(parsed)).not.toContain("secret");
  });

  test("takes a text from a sender Messages filters as from that number, read by its own chat", () => {
    const chat_guid = "SMS;-;+15551230001(smsft)";
    const parsed = parseImsgEnvelope(envelope({ from: "+15551230001(smsft)", chat_guid }));
    expect(parsed).toMatchObject({ from: "+15551230001", chat_guid });
    expect(imsgReadCommand(parsed!)).toBe(`cast imsg read '${chat_guid}'`);
    expect(imsgReadCommand(parseImsgEnvelope(envelope())!)).toBe("cast imsg read '+15551230001'");
  });

  test("takes a text from a short code, filtered or not, read by its chat since bare digits name a chat id", () => {
    for (const chat_guid of ["any;-;72345", "any;-;72345(smsft)"]) {
      const parsed = parseImsgEnvelope(envelope({ from: chat_guid.slice(6), chat_guid }));
      expect(parsed).toMatchObject({ from: "72345", chat_guid });
      expect(imsgReadCommand(parsed!)).toBe(`cast imsg read '${chat_guid}'`);
    }
  });

  test("refuses a guid that could not sit safely in a command line", () => {
    expect(parseImsgEnvelope(envelope({ chat_guid: "x'; rm -rf ~" }))).toBeNull();
    expect(parseImsgEnvelope(envelope({ message_guid: "" }))).toBeNull();
    expect(parseImsgEnvelope(envelope({ chat_id: "10" }))).toBeNull();
    expect(parseImsgEnvelope(envelope({ from: "a;b@example.com" }))).toBeNull();
  });
});

describe("POST /cli/imsg/event", () => {
  test("a bad token fires nothing", async () => {
    const s = await setup();
    const id = await trigger(s, {}, { originating_conversation_id: s.privateConv });
    expect(await post(s, { envelope: envelope() }, "cc_wrong")).toMatchObject({ code: "UNAUTHORIZED" });
    expect(await pending(s, id)).toEqual([]);
  });

  test("fires the owner's trigger whose from: matches canonically, once per message guid", async () => {
    const s = await setup();
    const match = await trigger(s, { from: "+1 555 123 0001" }, { originating_conversation_id: s.privateConv });
    const miss = await trigger(s, { from: "bob@example.com" }, { originating_conversation_id: s.privateConv });
    expect(await post(s, { envelope: envelope() })).toEqual({ status: "accepted" });

    const events = await pending(s, match);
    expect(events).toHaveLength(1);
    expect(events[0]).toMatchObject({ event_type: "imessage", read: "cast imsg read '+15551230001'" });
    expect(events[0].title).toContain("+15551230001");
    expect(events[0].title).toContain("iMessage;-;+15551230001");
    expect(await pending(s, miss)).toEqual([]);

    // The second Mac on the same Apple ID posts the same message: nobody is woken twice.
    expect(await post(s, { envelope: envelope({ chat_id: 42 }) })).toEqual({ status: "duplicate" });
    expect(await pending(s, match)).toHaveLength(1);
  });

  test("chat: narrows to one chat guid", async () => {
    const s = await setup();
    const group = await trigger(s, { chat: "iMessage;+;chat123" }, { originating_conversation_id: s.privateConv });
    await post(s, { envelope: envelope() });
    expect(await pending(s, group)).toEqual([]);
    await post(s, { envelope: envelope({ message_guid: "g2", chat_guid: "iMessage;+;chat123", is_group: true, from: "bob@example.com" }) });
    const [event] = await pending(s, group);
    expect(event.read).toBe("cast imsg read 'iMessage;+;chat123'");
  });

  test("a text from codecast's own Linq line never fires", async () => {
    const s = await setup();
    const id = await trigger(s, {}, { originating_conversation_id: s.privateConv });
    expect(await post(s, { envelope: envelope({ from: "+1 (555) 000-9999", chat_guid: "iMessage;-;+15550009999" }) })).toEqual({ status: "own_line" });
    expect(await pending(s, id)).toEqual([]);
  });

  test("with no trigger armed nothing is fired and no receipt is kept", async () => {
    const s = await setup();
    expect(await post(s, { envelope: envelope() })).toEqual({ status: "accepted" });
    expect(await s.t.run(async (ctx) => (await ctx.db.query("imsg_event_receipts").collect()).length)).toBe(0);
  });

  test("only the token's owner's triggers fire", async () => {
    const s = await setup();
    const ashTrigger = await trigger(s, {}, { originating_conversation_id: s.privateConv });
    await post(s, { envelope: envelope() }, SAM_TOKEN);
    expect(await pending(s, ashTrigger)).toEqual([]);
  });

  test("a run whose session is not private to the owner learns only that a text matched", async () => {
    const s = await setup();
    const teamRun = await trigger(s, { from: "+15551230001" }, { originating_conversation_id: s.teamConv });
    const spawned = await trigger(s, {});
    await post(s, { envelope: envelope() });
    for (const id of [teamRun, spawned]) {
      const [event] = await pending(s, id);
      expect(event.title).toBe(REDACTED_IMSG_REF.title);
      expect(event.read).toBeUndefined();
      expect(JSON.stringify(event)).not.toMatch(/5551230001|chat123|iMessage;/);
    }
  });
});
