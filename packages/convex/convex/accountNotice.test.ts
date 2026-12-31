import { afterEach, beforeEach, describe, expect, setDefaultTimeout, test } from "bun:test";
import { convexTest } from "convex-test";
import schema from "./schema";
import { internal } from "./_generated/api";
import { allModules } from "./testModules.testkit";
import { assertApprovedText, personalBody, textSum } from "./accountNotice";
import { sha256Hex } from "./lib/hash";
import { purgeAccountPass } from "./accountDelete";

setDefaultTimeout(120_000);

const SUBJECT = "A made-up subject";
const BODY = "Hi [first name],\n\nA made-up <line>.\n\n- one\n- two";
const LIST = "# made up\nprobe.dev\n";
const NO_TESTS = { test_list: LIST, test_list_sum: await sha256Hex(LIST) };

const realFetch = globalThis.fetch;
const realTimeout = globalThis.setTimeout;
const realKey = process.env.RESEND_API_KEY;
const realConsole = { log: console.log, warn: console.warn, error: console.error };
let mails: any[] = [];
let logged = "";
let answerHeaders: Record<string, string> = {};
let answer: (to: string) => number | "no answer" = () => 200;

beforeEach(() => {
  mails = [];
  logged = "";
  answer = () => 200;
  answerHeaders = {};
  process.env.RESEND_API_KEY = "made-up";
  globalThis.fetch = (async (_url: string, init: any) => {
    const mail = JSON.parse(init.body);
    const said = answer(mail.to[0]);
    if (said === "no answer") throw new Error(`no answer for ${mail.to[0]}`);
    if (said === 200) mails.push({ ...mail, once: init.headers["Idempotency-Key"] });
    return new Response(`about ${mail.to[0]}`, { status: said, headers: answerHeaders });
  }) as unknown as typeof fetch;
  // The pause between mails, and nothing longer.
  globalThis.setTimeout = ((fn: any, ms?: number, ...rest: any[]) => realTimeout(fn, ms === 600 ? 0 : ms, ...rest)) as any;
  for (const k of ["log", "warn", "error"] as const) console[k] = (...a: any[]) => { logged += a.map(String).join(" ") + "\n"; };
});
afterEach(() => {
  globalThis.fetch = realFetch;
  globalThis.setTimeout = realTimeout;
  if (realKey === undefined) delete process.env.RESEND_API_KEY; else process.env.RESEND_API_KEY = realKey;
  Object.assign(console, realConsole);
});

type Person = { email?: string; name?: string; optedOut?: boolean; deleted?: boolean; github?: string; synced?: boolean; bot?: boolean };

async function world(people: Person[]) {
  const t = convexTest(schema, allModules);
  const ids = await t.run(async (ctx) => {
    const out: any[] = [];
    for (const p of people) {
      const id = await ctx.db.insert("users", {
        email: p.email, name: p.name, github_id: p.github, ...(p.bot ? { is_bot: true } : {}),
        ...(p.optedOut ? { notification_preferences: { email_notifications: false } } : {}),
      } as any);
      if (!p.deleted) await ctx.db.insert("authAccounts", { userId: id, provider: "github", providerAccountId: String(id) } as any);
      if (p.synced) await ctx.db.insert("conversations", { user_id: id, agent_type: "claude_code", session_id: String(id), started_at: 1, updated_at: 1, message_count: 1, is_private: true, status: "completed" } as any);
      out.push(id);
    }
    return out;
  });
  const text = { subject: SUBJECT, body: BODY, sum: await textSum(SUBJECT, BODY) };
  const settled = async () => { await t.finishInProgressScheduledFunctions(); for (let i = 0; i < 20; i++) { await new Promise((r) => realTimeout(r, 5)); await t.finishInProgressScheduledFunctions(); } };
  return { t, ids, text, settled };
}

const PEOPLE: Person[] = [
  { email: "ada@people.dev", name: "Ada Made Up", synced: true },
  { email: "ben@people.dev" },
  { email: "cleo@people.dev", name: "Cleo", optedOut: true, synced: true },
  { email: "dan@people.dev", name: "Dan", deleted: true, synced: true },
  { email: "eve@people.dev", deleted: true },
  { email: "fay@people.dev", deleted: true, github: "7" },
  { email: "Ada@People.dev", name: "Ada again" },
  { email: "x@example.com", synced: true },
  { email: "y@probe.dev", synced: true },
  { email: "bot@people.dev", bot: true },
  { name: "No address", synced: true },
];
const everyone = { scope: "everyone" as const, groups: ["normal", "opted_out", "deleted", "never_signed_in"] as any };

describe("the text", () => {
  test("takes the first name, or drops it", () => {
    expect(personalBody(BODY, "Ada Made Up")).toStartWith("Hi Ada,\n");
    expect(personalBody(BODY, undefined)).toStartWith("Hi,\n");
    expect(personalBody(BODY, "ben@people.dev")).toStartWith("Hi,\n");
  });
  test("must match its sum and hold no other placeholder", async () => {
    const sum = await textSum(SUBJECT, BODY);
    await assertApprovedText({ subject: SUBJECT, body: BODY, sum });
    await expect(assertApprovedText({ subject: SUBJECT, body: BODY + " ", sum })).rejects.toThrow(/approved/);
    const open = "Write to [contact address].";
    await expect(assertApprovedText({ subject: SUBJECT, body: open, sum: await textSum(SUBJECT, open) })).rejects.toThrow(/placeholder/);
  });
});

test("count gives each group its own number, one per address, and sends nothing", async () => {
  const { t, ids } = await world(PEOPLE);
  expect(await t.action(internal.accountNotice.count, { ...NO_TESTS, vault_owner: ids[0] })).toEqual({
    everyone: { normal: 2, opted_out: 1, deleted: 2, never_signed_in: 1 },
    used: { normal: 1, opted_out: 1, deleted: 2, never_signed_in: 0 },
    tests: 3,
    no_address: 1,
    vault: { outside: 0, in_teams_by_others: 0 },
  });
  expect(mails).toEqual([]);
});

test("used: a conversation, a GitHub connection or team chat; an account with none of them is left out", async () => {
  const { t, ids, text, settled } = await world([
    { email: "convo@people.dev", synced: true }, { email: "hub@people.dev", github: "9" }, { email: "chat@people.dev" }, { email: "none@people.dev" },
  ]);
  await t.run((ctx) => ctx.db.insert("chat_reads", { user_id: ids[2], channel_id: "c", team_id: "t", last_read_at: 1, notify_level: "all", updated_at: 1 } as any));
  const counted = await t.action(internal.accountNotice.count, { ...NO_TESTS, vault_owner: ids[0] });
  expect([counted.everyone.normal, counted.used.normal]).toEqual([4, 3]);
  await t.action(internal.accountNotice.test, { user_id: ids[0], ...text, ...NO_TESTS });
  mails = [];
  await t.action(internal.accountNotice.send, { ...text, ...NO_TESTS, scope: "used", groups: ["normal"], approved_number: 3 });
  await settled();
  expect(mails.map((m) => m.to[0]).sort()).toEqual(["chat@people.dev", "convo@people.dev", "hub@people.dev"]);
});

test("the test copy says whether Resend's answer carried the free plan's daily quota", async () => {
  const { t, ids, text } = await world(PEOPLE);
  await t.action(internal.accountNotice.count, { ...NO_TESTS, vault_owner: ids[0] });
  answerHeaders = { "x-resend-daily-quota": "3" };
  expect(await t.action(internal.accountNotice.test, { user_id: ids[0], ...text, ...NO_TESTS })).toEqual({ sent: 1, daily_quota_header: true });
});

test("count says how many filled Vault entries are other people's, and nothing about them", async () => {
  const { t, ids } = await world(PEOPLE);
  await t.run(async (ctx) => {
    const [mine, other] = [await ctx.db.insert("teams", { name: "a" } as any), await ctx.db.insert("teams", { name: "b" } as any)];
    await ctx.db.insert("team_memberships", { user_id: ids[0], team_id: mine, role: "member", joined_at: 1 } as any);
    const entry = (workspace: string, created_by: any, status = "ready") =>
      ctx.db.insert("secrets", { workspace, short_id: "s", name: "made-up-name", kind: "key", status, created_by, created_at: 1, updated_at: 1 } as any);
    await entry(`user:${ids[0]}`, ids[0]);
    await entry(`team:${mine}`, ids[0]);
    await entry(`team:${mine}`, ids[1]);
    await entry(`team:${other}`, ids[1]);
    await entry(`user:${ids[1]}`, ids[1]);
    await entry(`user:${ids[1]}`, ids[1], "requested");
  });
  const counted = await t.action(internal.accountNotice.count, { ...NO_TESTS, vault_owner: ids[0] });
  expect(counted.vault).toEqual({ outside: 2, in_teams_by_others: 1 });
  expect(JSON.stringify(counted)).not.toContain("made-up");
});

test("vaultUse tells who created entries from who read them, per workspace, and shows no address or entry", async () => {
  const { t, ids } = await world([{ email: "owner@people.dev" }, { email: "user@people.dev" }, { email: "bot@example.test" }, { email: "reader@people.dev" }]);
  const DAY = 86_400_000;
  const [one, two] = await t.run(async (ctx) => {
    await ctx.db.patch(ids[1], { name: "user@people.dev", hide_email: true } as any);
    const teams = [await ctx.db.insert("teams", { name: "Acme boss@people.dev" } as any), await ctx.db.insert("teams", { name: "Acme boss@people.dev" } as any)];
    const entry = (created_by: any, fields: object = {}) =>
      ctx.db.insert("secrets", { workspace: `user:${created_by}`, short_id: "sec-77", name: "made-up-name", kind: "key", status: "ready", created_by, created_at: DAY, updated_at: 1, ...fields } as any);
    const event = (secret_id: any, kind: string, actor_user_id: any, at: number) => ctx.db.insert("secret_events", { secret_id, workspace: "w", secret_name: "made-up-name", kind, actor_user_id, at } as any);
    await entry(ids[0]);
    const shared = await entry(ids[1], { workspace: `team:${teams[0]}`, team_id: teams[0] });
    await event(shared, "created", ids[1], DAY);
    await event(shared, "read", ids[3], 3 * DAY);
    await event(shared, "revealed", ids[3], 4 * DAY);
    await entry(ids[1], { workspace: `team:${teams[0]}`, team_id: teams[0], kind: "login", created_at: 2 * DAY });
    await entry(ids[1], { workspace: `team:${teams[1]}`, team_id: teams[1], managed_by: "mcp_server" });
    await entry(ids[1], { status: "requested" });
    await entry(ids[2]);
    return teams.map((id) => `team:${id}`);
  });
  const got = await t.action(internal.accountNotice.vaultUse, { ...NO_TESTS, vault_owner: ids[0] });
  expect(got.created).toHaveLength(4);
  expect(got.created[0]).toEqual({ workspace: one, user_id: ids[1], entries: 2, kinds: { key: 1, login: 1 }, managed: 0, read_by_anyone: 1, first_created: "1970-01-02", last_created: "1970-01-03" });
  expect(got.created.find((c) => c.workspace === two)).toMatchObject({ user_id: ids[1], entries: 1, managed: 1, read_by_anyone: 0 });
  expect(got.read).toEqual([{ workspace: one, user_id: ids[3], entries: 1, reads: 2, last_read: "1970-01-05", more: false }]);
  expect([ids[0], ids[1], ids[2], ids[3]].map((id) => [got.labels[id].owner, got.labels[id].test])).toEqual([[true, false], [false, false], [false, true], [false, false]]);
  for (const hidden of ["made-up", "sec-77", "@"]) expect(JSON.stringify(got)).not.toContain(hidden);
});

test("one opt-out counts for every account with that address", async () => {
  const { t, ids } = await world([{ email: "sam@people.dev", optedOut: true }, { email: "Sam@people.dev", synced: true }]);
  const counted = await t.action(internal.accountNotice.count, { ...NO_TESTS, vault_owner: ids[0] });
  expect(counted.everyone).toEqual({ normal: 0, opted_out: 1, deleted: 0, never_signed_in: 0 });
  expect(counted.used).toEqual(counted.everyone);
});

test("a line of the test list that names nobody is refused without showing it", async () => {
  const { t, ids } = await world(PEOPLE);
  const count = async (test_list: string) => t.action(internal.accountNotice.count, { test_list, test_list_sum: await sha256Hex(test_list), vault_owner: ids[0] });
  for (const line of ["qa@people.dev", "not-an-id"]) {
    const said = await count(line).then(() => "counted", (e) => String(e));
    expect(said).toContain("The list of test accounts has a line");
    expect(said).not.toContain(line);
  }
  expect((await count(`${ids[1]}\n`)).everyone.normal).toBe(2); // ada, and y@probe.dev now that its domain is not listed
});

describe("send", () => {
  test("goes once to each address of the named groups, as approved, and logs no address", async () => {
    const { t, ids, text, settled } = await world(PEOPLE);
    await t.action(internal.accountNotice.count, { ...NO_TESTS, vault_owner: ids[0] });
    expect(await t.action(internal.accountNotice.test, { user_id: ids[0], ...text, ...NO_TESTS })).toEqual({ sent: 1, daily_quota_header: false });
    expect(mails.map((m) => m.to)).toEqual([["ada@people.dev"]]);
    mails = [];
    expect(await t.action(internal.accountNotice.send, { ...text, ...NO_TESTS, scope: "everyone", groups: ["normal", "opted_out"], approved_number: 3 })).toEqual({ queued: 3 });
    await settled();
    expect(mails.map((m) => m.to[0]).sort()).toEqual(["ada@people.dev", "ben@people.dev", "cleo@people.dev"]);
    const ada = mails.find((m) => m.to[0] === "ada@people.dev");
    expect(ada.from).toContain("support@codecast.sh");
    expect(ada.subject).toBe(SUBJECT);
    expect(ada.text).toBe(BODY.replace("[first name]", "Ada"));
    expect(ada.html).toContain("A made-up &lt;line&gt;.");
    expect(ada.headers).toBeUndefined();
    expect(new Set(mails.map((m) => m.once)).size).toBe(3);

    await expect(t.action(internal.accountNotice.send, { ...text, ...NO_TESTS, ...everyone, approved_number: 99 })).rejects.toThrow(/started before/);
    await t.mutation(internal.accountNotice.resume, text);
    await settled();
    expect(mails).toHaveLength(3);
    expect(await t.query(internal.accountNotice.status, {})).toEqual({ queued: 0, claimed: 0, sent: 3, failed: 0, stopped: 0, changed: 0, total: 3 });
    expect(logged).not.toContain("@");
    expect(JSON.stringify(await t.run((ctx) => ctx.db.query("account_notice_mails").collect()))).not.toContain("@");
  });

  test("refuses above the approved number, without a group, and without a test copy", async () => {
    const { t, ids, text } = await world(PEOPLE);
    await expect(t.action(internal.accountNotice.test, { user_id: ids[0], ...text, ...NO_TESTS })).rejects.toThrow(/counted yet/);
    await t.action(internal.accountNotice.count, { ...NO_TESTS, vault_owner: ids[0] });
    await expect(t.action(internal.accountNotice.send, { ...text, ...NO_TESTS, ...everyone, approved_number: 6 })).rejects.toThrow(/No test copy/);
    await t.action(internal.accountNotice.test, { user_id: ids[0], ...text, ...NO_TESTS });
    mails = [];
    await expect(t.action(internal.accountNotice.send, { ...text, ...NO_TESTS, ...everyone, approved_number: 3 })).rejects.toThrow(/above the approved/);
    await expect(t.action(internal.accountNotice.send, { ...text, ...NO_TESTS, ...everyone, approved_number: 7 })).rejects.toThrow(/above the 6 counted/);
    const other = { test_list: "other.dev", test_list_sum: await sha256Hex("other.dev") };
    await expect(t.action(internal.accountNotice.send, { ...text, ...other, ...everyone, approved_number: 9 })).rejects.toThrow(/not the one of the count/);
    await expect(t.action(internal.accountNotice.send, { ...text, ...NO_TESTS, test_list: "other.dev", ...everyone, approved_number: 6 })).rejects.toThrow(/match its sum/);
    await expect(t.action(internal.accountNotice.send, { ...text, ...NO_TESTS, scope: "everyone", groups: [], approved_number: 9 })).rejects.toThrow(/group/);
    await expect(t.action(internal.accountNotice.send, { ...text, ...NO_TESTS, scope: "everyone", approved_number: 9 } as any)).rejects.toThrow();
    expect(mails).toEqual([]);
    expect((await t.query(internal.accountNotice.status, {})).total).toBe(0);
  });

  test("a refused mail can go again; one without an answer never does", async () => {
    const { t, ids, text, settled } = await world(PEOPLE);
    await t.action(internal.accountNotice.count, { ...NO_TESTS, vault_owner: ids[0] });
    await t.action(internal.accountNotice.test, { user_id: ids[0], ...text, ...NO_TESTS });
    mails = [];
    answer = (to) => (to.startsWith("ben") ? 429 : to.startsWith("cleo") ? "no answer" : 200);
    await t.action(internal.accountNotice.send, { ...text, ...NO_TESTS, ...everyone, approved_number: 6 });
    await settled();
    expect(await t.query(internal.accountNotice.status, {})).toMatchObject({ sent: 4, failed: 1, claimed: 1 });
    answer = () => 200;
    await t.mutation(internal.accountNotice.resume, text);
    await settled();
    expect(mails.map((m) => m.to[0]).sort()).toEqual(["ada@people.dev", "ben@people.dev", "dan@people.dev", "eve@people.dev", "fay@people.dev"]);
    expect(logged).not.toContain("@");
  });

  const seven = [1, 2, 3, 4, 5, 6, 7].map((n) => ({ email: `p${n}@people.dev` }));
  async function tested(people: Person[]) {
    const w = await world(people);
    await w.t.action(internal.accountNotice.count, { ...NO_TESTS, vault_owner: w.ids[0] });
    await w.t.action(internal.accountNotice.test, { user_id: w.ids[0], ...w.text, ...NO_TESTS });
    mails = [];
    return w;
  }

  test("a stop in the middle lets no further mail out, and resume sends the rest once", async () => {
    const { t, text, settled } = await tested(seven);
    // The stop arrives while the second mail is on its way.
    const plain = globalThis.fetch;
    let stopped: any;
    globalThis.fetch = (async (url: string, init: any) => {
      if (mails.length === 1 && !stopped) stopped = await t.mutation(internal.accountNotice.stop, {});
      return plain(url, init);
    }) as unknown as typeof fetch;
    await t.action(internal.accountNotice.send, { ...text, ...NO_TESTS, ...everyone, approved_number: 7 });
    await settled();
    expect(stopped).toEqual({ stopped: 5 });
    expect(mails).toHaveLength(2);
    expect(await t.query(internal.accountNotice.status, {})).toMatchObject({ sent: 2, stopped: 5, failed: 0, queued: 0 });
    expect(await t.mutation(internal.accountNotice.resume, text)).toEqual({ queued: 5 });
    await settled();
    expect(mails.map((m) => m.to[0]).sort()).toEqual(seven.map((p) => p.email));
  });

  test("a daily limit holds the rest back for a day, also across a stop and a resume", async () => {
    const { t, text, settled } = await tested(seven);
    await expect(t.action(internal.accountNotice.send, { ...text, ...NO_TESTS, ...everyone, approved_number: 7, per_day: 0 })).rejects.toThrow(/per_day/);
    await t.action(internal.accountNotice.send, { ...text, ...NO_TESTS, ...everyone, approved_number: 7, per_day: 3 });
    await settled();
    expect(mails).toHaveLength(3);
    const waiting = await t.run((ctx) => ctx.db.system.query("_scheduled_functions").collect());
    const next = waiting.filter((f) => f.state.kind === "pending").map((f) => f.scheduledTime - Date.now());
    expect(next).toHaveLength(1);
    expect(next[0]).toBeGreaterThan(23.9 * 3_600_000);
    expect(next[0]).toBeLessThan(24.1 * 3_600_000);

    await t.mutation(internal.accountNotice.stop, {});
    await t.mutation(internal.accountNotice.resume, { ...text, per_day: 3 });
    await settled();
    expect(mails).toHaveLength(3);

    // A day later.
    const age = () => t.run(async (ctx) => { for (const m of await ctx.db.query("account_notice_mails").collect()) await ctx.db.patch(m._id, { updated_at: m.updated_at - 25 * 3_600_000 }); for (const s of await ctx.db.query("account_notice_slots").collect()) await ctx.db.patch(s._id, { taken_at: s.taken_at - 25 * 3_600_000 }); });
    await age();
    await t.action(internal.accountNotice.pass, { ...text, pass_no: 2 });
    expect(mails).toHaveLength(6);
    await age();
    await t.action(internal.accountNotice.pass, { ...text, pass_no: 2 });
    expect(new Set(mails.map((m) => m.to[0])).size).toBe(7);
    expect(mails).toHaveLength(7);
  });

  const optOut = (t: any, id: any) => t.run((ctx: any) => ctx.db.patch(id, { notification_preferences: { email_notifications: false } }));

  const purge = (t: any, id: any) => t.run(async (ctx: any) => { while (await purgeAccountPass(ctx, id)); });

  test("a second text goes once to the named accounts alone, beside a first send that is waiting", async () => {
    const people: Person[] = [...seven.slice(0, 4), { email: "off@people.dev", optedOut: true }, { email: "gone@people.dev", deleted: true, synced: true }, { email: "P1@people.dev" }];
    const { t, ids, text, settled } = await tested(people);
    await t.action(internal.accountNotice.send, { ...text, ...NO_TESTS, ...everyone, approved_number: 6, per_day: 2 });
    await settled();
    expect(mails).toHaveLength(2);
    mails = [];

    const second = { subject: "Another subject", body: "Hi [first name],\n\nAnother line.", sum: await textSum("Another subject", "Hi [first name],\n\nAnother line.") };
    const [p1, , p3, , off, gone, p1again] = ids;
    const named = { ...second, user_ids: [p1, p3, p3, off, gone, p1again], approved_number: 4 };
    await expect(t.mutation(internal.accountNotice.sendNamed, named)).rejects.toThrow(/No test copy/);
    await t.action(internal.accountNotice.test, { user_id: ids[1], ...second, ...NO_TESTS });
    mails = [];
    for (const approved_number of [3, 5]) await expect(t.mutation(internal.accountNotice.sendNamed, { ...named, approved_number })).rejects.toThrow(/4 addresses, not the approved/);
    await expect(t.mutation(internal.accountNotice.sendNamed, { ...named, body: "Other" })).rejects.toThrow(/approved one/);
    expect(await t.mutation(internal.accountNotice.sendNamed, named)).toEqual({ queued: 4 });
    await settled();
    // The account without a sign-in is skipped, and an address two accounts share gets one mail.
    expect(mails.map((m) => [m.to[0].toLowerCase(), m.subject]).sort()).toEqual([["off@people.dev", second.subject], ["p1@people.dev", second.subject], ["p3@people.dev", second.subject]]);
    expect(await t.query(internal.accountNotice.status, { kind: "named" })).toMatchObject({ sent: 3, changed: 1, queued: 0, total: 4 });
    await expect(t.mutation(internal.accountNotice.sendNamed, named)).rejects.toThrow(/started before/);

    // The first send keeps its queue, its text and its day: a stop of the second leaves it, and none of its slots are taken.
    expect(await t.mutation(internal.accountNotice.stop, { kind: "named" })).toEqual({ stopped: 0 });
    expect(await t.query(internal.accountNotice.status, {})).toMatchObject({ sent: 2, queued: 4, total: 6 });
    expect(await t.run((ctx) => ctx.db.query("account_notice_slots").collect())).toHaveLength(2);
    await expect(t.mutation(internal.accountNotice.resume, { ...text, kind: "named" })).rejects.toThrow(/not the one the send started with/);
    expect(logged).not.toContain("@");
  });

  test("a send stays started when every account it went to is deleted", async () => {
    const { t, ids, text, settled } = await tested(seven.slice(0, 3));
    await t.mutation(internal.accountNotice.sendNamed, { ...text, user_ids: [ids[1]], approved_number: 1 });
    await settled();
    expect(mails).toHaveLength(1);
    await purge(t, ids[1]);
    expect((await t.query(internal.accountNotice.status, { kind: "named" })).total).toBe(0);
    await expect(t.mutation(internal.accountNotice.sendNamed, { ...text, user_ids: [ids[2]], approved_number: 1 })).rejects.toThrow(/started before/);
    expect(mails).toHaveLength(1);
    // It says nothing about the other send, which goes and is then started for good as well.
    await t.action(internal.accountNotice.send, { ...text, ...NO_TESTS, ...everyone, approved_number: 2 });
    await settled();
    for (const id of [ids[0], ids[2]]) await purge(t, id);
    await expect(t.action(internal.accountNotice.send, { ...text, ...NO_TESTS, ...everyone, approved_number: 0 })).rejects.toThrow(/started before/);
    const starts = await t.run((ctx) => ctx.db.query("account_notice_starts").collect());
    expect(starts.map(({ _id, _creationTime, started_at, ...rest }) => rest)).toEqual([{ kind: "named" }, { kind: "send" }]);
  });

  test("the mail to named accounts takes no daily limit, and the first send's full day does not hold it", async () => {
    const { t, ids, text, settled } = await tested(seven.slice(0, 3));
    await t.mutation(internal.accountNotice.sendNamed, { ...text, user_ids: ids.slice(0, 2), approved_number: 2 });
    await t.mutation(internal.accountNotice.stop, { kind: "named" });
    const before = await t.query(internal.accountNotice.status, { kind: "named" });
    await expect(t.mutation(internal.accountNotice.resume, { ...text, kind: "named", per_day: 1 })).rejects.toThrow(/no daily limit/);
    expect(await t.query(internal.accountNotice.status, { kind: "named" })).toEqual(before);
    await t.run(async (ctx) => { for (let i = 0; i < 5; i++) await ctx.db.insert("account_notice_slots", { taken_at: Date.now() }); });
    await t.mutation(internal.accountNotice.resume, { ...text, kind: "named" });
    await settled();
    expect(mails.map((m) => m.to[0]).sort()).toEqual(["p1@people.dev", "p2@people.dev"]);
    expect(await t.run((ctx) => ctx.db.query("account_notice_slots").collect())).toHaveLength(5);
  });

  test("deleting a mailed account gives none of the day's limit back", async () => {
    const { t, ids, text, settled } = await tested(seven.slice(0, 3));
    await t.action(internal.accountNotice.send, { ...text, ...NO_TESTS, ...everyone, approved_number: 3, per_day: 1 });
    await settled();
    expect(mails.map((m) => m.to[0])).toEqual(["p1@people.dev"]);
    await purge(t, ids[0]);
    await t.mutation(internal.accountNotice.resume, { ...text, per_day: 1 });
    await settled();
    expect(mails).toHaveLength(1);
    expect(await t.query(internal.accountNotice.status, {})).toMatchObject({ queued: 2, sent: 0 });
  });

  test("an account deleted between the list and the queue leaves nothing in the log", async () => {
    const { t, ids, text, settled } = await tested([...seven.slice(0, 3), { email: "P3@people.dev" }]); // the first got the test copy
    const listed = await Promise.all([[ids[1]], [ids[2], ids[3]]].map(async (user_ids, i) => ({ user_ids, address_hash: await sha256Hex(`p${i + 2}@people.dev`) })));
    await purge(t, ids[1]);
    await purge(t, ids[2]);
    const started = await t.mutation(internal.accountNotice.start, {
      ...text, test_list_sum: NO_TESTS.test_list_sum, scope: "everyone", groups: ["normal"], approved_number: 2, mails: listed,
    });
    expect(started).toEqual({ queued: 1 });
    // Finish this send before the next test takes over the mail transport.
    await settled();
    expect(mails.map((m) => m.to[0])).toEqual(["P3@people.dev"]);
    const rows = await t.run((ctx) => ctx.db.query("account_notice_mails").collect());
    expect(rows.filter((r) => r.kind === "send").map((r) => [r.user_id, r.same_address])).toEqual([[ids[3], []]]);
    await settled(); // start schedules a pass; left running, it mails inside the next test
    expect(mails.map((m) => m.to[0])).toEqual(["P3@people.dev"]);
  });

  test("an address whose only account in scope is gone gets nothing", async () => {
    const { t, ids, text, settled } = await tested([{ email: "a@people.dev", synced: true }, { email: "b@people.dev", github: "9" }, { email: "B@people.dev" }]);
    await t.action(internal.accountNotice.send, { ...text, ...NO_TESTS, scope: "used", groups: ["normal"], approved_number: 2, per_day: 1 });
    await settled();
    expect(mails.map((m) => m.to[0])).toEqual(["a@people.dev"]);
    await purge(t, ids[1]);
    await t.mutation(internal.accountNotice.resume, text);
    await settled();
    expect(mails).toHaveLength(1);
    expect(await t.query(internal.accountNotice.status, {})).toMatchObject({ sent: 1, changed: 1, queued: 0 });
  });

  test("an account deleted while its mail is on its way does not stop the send", async () => {
    const { t, ids, text, settled } = await tested(seven);
    const plain = globalThis.fetch;
    let deleted = false;
    globalThis.fetch = (async (url: string, init: any) => {
      if (JSON.parse(init.body).to[0] === "p2@people.dev" && !deleted) {
        deleted = true;
        await t.run(async (ctx) => { while (await purgeAccountPass(ctx as any, ids[1])); });
      }
      return plain(url, init);
    }) as unknown as typeof fetch;
    await t.action(internal.accountNotice.send, { ...text, ...NO_TESTS, ...everyone, approved_number: 7 });
    await settled();
    expect(deleted).toBe(true);
    expect(mails).toHaveLength(7);
    expect(await t.query(internal.accountNotice.status, {})).toMatchObject({ sent: 6, queued: 0, claimed: 0, total: 6 });
  });

  test("who left the named groups while waiting gets nothing", async () => {
    const { t, ids, text, settled } = await tested([...seven.slice(0, 4), { email: "P4@people.dev" }]);
    await t.action(internal.accountNotice.send, { ...text, ...NO_TESTS, scope: "everyone", groups: ["normal"], approved_number: 4, per_day: 1 });
    await settled();
    expect(mails.map((m) => m.to[0])).toEqual(["p1@people.dev"]);
    await optOut(t, ids[1]);
    await t.run(async (ctx) => { for (const a of await ctx.db.query("authAccounts").collect()) if (a.userId === ids[2]) await ctx.db.delete(a._id); });
    await optOut(t, ids[4]); // the second account of p4's address
    await t.mutation(internal.accountNotice.resume, text);
    await settled();
    expect(mails).toHaveLength(1);
    expect(await t.query(internal.accountNotice.status, {})).toMatchObject({ sent: 1, changed: 3, queued: 0 });
  });

  test("a resume takes over from the pass before it, so one pass runs", async () => {
    const { t, text, settled } = await tested(seven);
    await t.action(internal.accountNotice.send, { ...text, ...NO_TESTS, ...everyone, approved_number: 7, per_day: 1 });
    await settled();
    await t.mutation(internal.accountNotice.stop, {});
    await t.run(async (ctx) => { for (const m of await ctx.db.query("account_notice_mails").collect()) if (m.state === "stopped") await ctx.db.patch(m._id, { state: "queued", pass_no: 2, per_day: undefined }); });
    await t.action(internal.accountNotice.pass, { ...text, pass_no: 1 });
    expect(mails).toHaveLength(1);
    await t.action(internal.accountNotice.pass, { ...text, pass_no: 2 });
    expect(mails).toHaveLength(7);
  });

  test("stops after three failures in a row", async () => {
    const { t, ids, text, settled } = await world([1, 2, 3, 4, 5].map((n) => ({ email: `p${n}@people.dev` })));
    await t.action(internal.accountNotice.count, { ...NO_TESTS, vault_owner: ids[0] });
    await t.action(internal.accountNotice.test, { user_id: ids[0], ...text, ...NO_TESTS });
    answer = () => 401;
    await t.action(internal.accountNotice.send, { ...text, ...NO_TESTS, ...everyone, approved_number: 5 });
    await settled();
    expect(await t.query(internal.accountNotice.status, {})).toMatchObject({ failed: 3, queued: 2, sent: 0 });
  });
});
