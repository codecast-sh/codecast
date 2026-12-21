// POST /whisk/events end to end: Whisk's signature, the mapping from a Whisk
// connection to a codecast person, the dedupe, the `mail` trigger firing on a
// filter match and not without one, and the privacy downgrade a run whose
// session is not private to the mail's owner gets (sd-5121).
import { afterEach, beforeEach, describe, expect, setDefaultTimeout, test } from "bun:test";
import { createHmac } from "node:crypto";
import { convexTest } from "convex-test";
import schema from "./schema";
import { allModules } from "./testModules.testkit";
import { WHISK_EVENTS_PATH } from "./whiskEvents";
import { REDACTED_MAIL_REF } from "./lib/whiskEvents";

setDefaultTimeout(120_000);

const SECRET = "whisk-app-secret";
let savedSecret: string | undefined;
beforeEach(() => {
  savedSecret = process.env.WHISK_APP_SECRET_CODECAST;
  process.env.WHISK_APP_SECRET_CODECAST = SECRET;
});
afterEach(() => {
  if (savedSecret === undefined) delete process.env.WHISK_APP_SECRET_CODECAST;
  else process.env.WHISK_APP_SECRET_CODECAST = savedSecret;
});

const envelope = (over: Record<string, unknown> = {}) => ({
  type: "mail.received",
  app_session: "conn_ash",
  whisk_user_id: "whisk_ash",
  account_email: "ash@example.dev",
  thread_id: "thread1",
  message_id: "msg1",
  from: { email: "ada@lovelace.org", name: "Ada Lovelace" },
  subject: "The engine notes",
  received_at: Date.now(),
  ...over,
});

async function setup() {
  const t = convexTest(schema, allModules);
  const ids = await t.run(async (ctx) => {
    const ash = await ctx.db.insert("users", { name: "Ash", email: "ash@example.dev" } as any);
    const sam = await ctx.db.insert("users", { name: "Sam", email: "sam@example.dev" } as any);
    const team = await ctx.db.insert("teams", { name: "Team", invite_code: "TEAM1234", created_at: 1 } as any);
    await ctx.db.insert("team_memberships", { user_id: ash, team_id: team, role: "member", joined_at: 1, visibility: "full" } as any);
    for (const [user, conn] of [[ash, "conn_ash"], [sam, "conn_sam"]] as const) {
      await ctx.db.insert("app_installations", {
        provider: "whisk",
        scope_user_id: user,
        connected_by: user,
        access_token_enc: "sealed",
        account_id: conn === "conn_ash" ? "whisk_ash" : "whisk_sam",
        granted_scopes: ["mail.read"],
        config: { mailboxes: "", connection_id: conn },
        created_at: 1,
        updated_at: 1,
      } as any);
    }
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
    return { ash, sam, team, privateConv, teamConv };
  });
  return { t, ...ids };
}

type Setup = Awaited<ReturnType<typeof setup>>;

async function trigger(s: Setup, name: string, filter: Record<string, unknown>, fields: Record<string, unknown> = {}) {
  return await s.t.run(async (ctx) =>
    ctx.db.insert("agent_tasks", {
      user_id: s.ash,
      title: name,
      prompt: "Answer it",
      status: "scheduled",
      schedule_type: "event",
      event_filter: { event_type: "mail", ...filter },
      retry_count: 0,
      run_count: 0,
      created_at: 1,
      mode: "apply",
      ...fields,
    } as any),
  );
}

async function post(s: Setup, body: unknown, opts: { secret?: string; ts?: number } = {}) {
  const raw = JSON.stringify(body);
  const ts = String(Math.floor((opts.ts ?? Date.now()) / 1000));
  const signature = `sha256=${createHmac("sha256", opts.secret ?? SECRET).update(`${ts}.${raw}`).digest("hex")}`;
  const res = await s.t.fetch(WHISK_EVENTS_PATH, {
    method: "POST",
    headers: { "Content-Type": "application/json", "X-Whisk-Timestamp": ts, "X-Whisk-Signature": signature },
    body: raw,
  });
  // The trigger match is scheduled; let it run.
  await new Promise((resolve) => setTimeout(resolve, 0));
  await s.t.finishInProgressScheduledFunctions();
  return res;
}

const pending = (s: Setup, id: any) => s.t.run(async (ctx) => ((await ctx.db.get(id)) as any)?.pending_events ?? []);

describe("POST /whisk/events", () => {
  test("a bad or stale signature is refused and fires nothing", async () => {
    const s = await setup();
    const id = await trigger(s, "any", {}, { originating_conversation_id: s.privateConv });
    expect((await post(s, envelope(), { secret: "wrong" })).status).toBe(401);
    expect((await post(s, envelope(), { ts: Date.now() - 10 * 60_000 })).status).toBe(401);
    expect(await pending(s, id)).toEqual([]);
  });

  test("a connection codecast does not hold is 410, and a malformed envelope 400", async () => {
    const s = await setup();
    expect((await post(s, envelope({ app_session: "conn_other" }))).status).toBe(410);
    expect((await post(s, envelope({ thread_id: "a b" }))).status).toBe(400);
  });

  test("fires the owner's trigger whose from filter matches, once per message", async () => {
    const s = await setup();
    const match = await trigger(s, "from ada", { from: "ada@lovelace.org" }, { originating_conversation_id: s.privateConv });
    const miss = await trigger(s, "from bob", { from: "bob@example.dev" }, { originating_conversation_id: s.privateConv });
    const res = await post(s, envelope());
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ status: "accepted" });

    const events = await pending(s, match);
    expect(events).toHaveLength(1);
    expect(events[0]).toMatchObject({ event_type: "mail", read: "whisk read thread1" });
    expect(events[0].title).toContain("Ada Lovelace <ada@lovelace.org>");
    expect(events[0].title).toContain("The engine notes");
    expect(await pending(s, miss)).toEqual([]);

    // Whisk retries, or Gmail replays the message: nobody is woken twice.
    const again = await post(s, envelope());
    expect(await again.json()).toEqual({ status: "duplicate" });
    expect(await pending(s, match)).toHaveLength(1);
  });

  test("maps the event to the connection's person: another person's trigger never fires", async () => {
    const s = await setup();
    const samTrigger = await s.t.run(async (ctx) =>
      ctx.db.insert("agent_tasks", {
        user_id: s.sam, title: "sam", prompt: "p", status: "scheduled", schedule_type: "event",
        event_filter: { event_type: "mail" }, retry_count: 0, run_count: 0, created_at: 1, mode: "apply",
      } as any),
    );
    const ashTrigger = await trigger(s, "ash", {}, { originating_conversation_id: s.privateConv });
    await post(s, envelope());
    expect(await pending(s, ashTrigger)).toHaveLength(1);
    expect(await pending(s, samTrigger)).toEqual([]);
  });

  test("mail that wakes no trigger leaves no receipt", async () => {
    const s = await setup();
    await post(s, envelope());
    const receipts = await s.t.run((ctx) => ctx.db.query("whisk_mail_receipts").collect());
    expect(receipts).toEqual([]);
  });

  test("a run whose session is not private to the owner learns only that mail matched", async () => {
    const s = await setup();
    const teamRun = await trigger(s, "team session", { from: "ada" }, { originating_conversation_id: s.teamConv });
    const spawned = await trigger(s, "fresh session", { from: "ada" });
    // A --spawn trigger keeps its parent in target_conversation_id, but its
    // runs start fresh sessions, so a private parent proves nothing.
    const spawnedFromPrivate = await trigger(s, "fresh from private", { from: "ada" }, { target_conversation_id: s.privateConv });
    await post(s, envelope());
    for (const id of [teamRun, spawned, spawnedFromPrivate]) {
      const [event] = await pending(s, id);
      expect(event.title).toBe(REDACTED_MAIL_REF.title);
      expect(event.read).toBeUndefined();
      expect(JSON.stringify(event)).not.toMatch(/Ada|lovelace|engine|thread1/i);
    }
  });
});
