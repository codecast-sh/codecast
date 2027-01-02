// Where a Vault read came from, in its trail, and the rule for a read that
// names a session codecast does not know.
import { presentToken } from "@platform/auth/tokenFormat";
import { expect, setDefaultTimeout, test } from "bun:test";
import { earlierHolder } from "./lib/vaultTrail";
import { ANA_TOKEN, STRIPE, api, seed, useVaultTestEnv } from "./secrets.testkit";

setDefaultTimeout(60_000);
useVaultTestEnv();

test("a read's trail names its machine and trigger; a token bound to a machine names it without being told", async () => {
  const { t, as, ana, ben, acme } = await seed();
  await as(ana).action(api.secrets.create, { name: "stripe-test", kind: "key", payload: { value: STRIPE }, team_id: acme });
  const [mac, box] = ["a1b2c3d4e5f60718", "0f0f0f0f0f0f0f0f"];
  await t.run(async (ctx: any) => {
    await ctx.db.insert("devices", { user_id: ana, device_id: mac, label: "macOS - studio", platform: "darwin", last_seen: Date.now() });
    for (const [short_id, user_id] of [["tr-7", ana], ["tr-8", ben]] as const) {
      await ctx.db.insert("agent_tasks", { user_id, short_id, title: "Check mentions", prompt: "p", schedule_type: "recurring", status: "scheduled", created_at: Date.now() });
    }
  });
  const route = async (api_token: string, headers: Record<string, string> = {}, body: Record<string, unknown> = {}) => {
    const res = await t.fetch("/cli/vault/read", { method: "POST", headers, body: JSON.stringify({ api_token, refs: ["stripe-test"], purpose: "run", ...body }) });
    expect((await res.json()).secrets[0].payload).toEqual({ value: STRIPE });
    const { machine, trigger, unknown_session } = (await as(ana).query(api.secrets.events, { ref: "stripe-test" }))[0];
    return { machine, trigger, unknown_session };
  };
  expect(await route(ANA_TOKEN, { "x-codecast-device": mac, "x-codecast-trigger": "tr-7" })).toEqual({ machine: "studio", trigger: "tr-7", unknown_session: undefined });
  // An older cast sends no header; its token says the machine when it is bound to one.
  expect(await route(presentToken(ANA_TOKEN, mac))).toEqual({ machine: "studio", trigger: undefined, unknown_session: undefined });
  expect(await route(ANA_TOKEN)).toEqual({ machine: undefined, trigger: undefined, unknown_session: undefined });
  // A machine with no row goes by its id; a teammate's trigger is not taken; a session nobody knows is marked.
  expect(await route(ANA_TOKEN, { "x-codecast-device": box, "x-codecast-trigger": "tr-8" }, { conversation: "no-such-session" })).toEqual({ machine: box, trigger: undefined, unknown_session: true });
});

test("a read naming an unknown session goes through until the rule says refuse; listed triggers and machines are spared, and no session is always fine", async () => {
  const { t, as, ana, acme } = await seed();
  await as(ana).action(api.secrets.create, { name: "stripe-test", kind: "key", payload: { value: STRIPE }, team_id: acme });
  const mac = "a1b2c3d4e5f60718";
  await t.run(async (ctx: any) => ctx.db.insert("agent_tasks", { user_id: ana, short_id: "tr-7", title: "Check", prompt: "p", schedule_type: "recurring", status: "scheduled", created_at: Date.now() }));
  const set = (rule: string) => t.mutation(api.systemConfig.setVaultUnknownSession, { rule, api_token: ANA_TOKEN });
  const ask = async (extra: Record<string, unknown> = {}) => {
    const r = await t.action(api.secrets.cliRead, { api_token: ANA_TOKEN, refs: ["stripe-test"], purpose: "run", conversation: "no-such-session", ...extra });
    return r.secrets ? "read" : r.error;
  };
  const reads = async () => (await as(ana).query(api.secrets.events, { ref: "stripe-test" })).filter((e: any) => e.kind === "read").length;
  const refused = expect.stringMatching(/names a session codecast does not know/);

  expect(await ask()).toBe("read");
  await expect(set("refuse")).rejects.toThrow("Admin access required");
  await t.run(async (ctx: any) => ctx.db.patch(ana, { staff: true }));
  await expect(set("off")).rejects.toThrow('The rule is "mark"');
  await set("refuse");
  const before = await reads();
  expect(await ask()).toEqual(refused);
  expect(await reads()).toBe(before);
  expect(await ask({ conversation: undefined })).toBe("read");
  expect(await ask({ conversation: "jx7ana1" })).toBe("read");
  await set(`refuse tr-7 ${mac}`);
  expect(await ask({ trigger: "tr-7" })).toBe("read");
  expect(await ask({ device_id: mac })).toBe("read");
  expect(await ask({ trigger: "tr-9" })).toEqual(refused);
  await set("mark");
  expect(await ask()).toBe("read");
});

test("a read naming an id a session has since left is that session's, and never passes the rule or Ask first on a guess", async () => {
  const { t, as, ana, ben, acme, conv } = await seed();
  await as(ana).action(api.secrets.create, { name: "stripe-test", kind: "key", payload: { value: STRIPE }, team_id: acme });
  const left = (user_id: string, session_id: string, conversation_id: string) =>
    t.run(async (ctx: any) => ctx.db.insert("left_session_ids", { user_id, session_id, conversation_id, left_at: Date.now() }));
  const other = await t.run(async (ctx: any) => {
    const { _id, _creationTime, ...row } = await ctx.db.get(conv);
    return ctx.db.insert("conversations", { ...row, session_id: "sess-ana-2", short_id: "jx7ana2" });
  });
  // The session moved from Claude to Codex; a job it started before still names the old id.
  await left(ana, "sess-before-switch", conv);
  // Two sessions used this one in turn, and this one is a teammate's record.
  await left(ana, "sess-shared", conv);
  await left(ana, "sess-shared", other);
  await left(ben, "sess-of-ben", conv);
  // One session is recorded with this id more often than the lookup reads, and another comes after.
  for (let i = 0; i < 16; i++) await left(ana, "sess-crowded", conv);
  expect(await t.run((ctx: any) => earlierHolder(ctx, ana, "sess-crowded"))).toBe(conv);
  await left(ana, "sess-crowded", other);
  const ask = async (conversation: string) => {
    const r = await t.action(api.secrets.cliRead, { api_token: ANA_TOKEN, refs: ["stripe-test"], purpose: "run", conversation });
    if (!r.secrets) return r.error ?? "held";
    const e = (await as(ana).query(api.secrets.events, { ref: "stripe-test" }))[0];
    return e.unknown_session ? "unknown" : e.session_short_id;
  };
  expect(await ask("sess-before-switch")).toBe("jx7ana1");
  expect(await ask("sess-shared")).toBe("unknown");
  expect(await ask("sess-of-ben")).toBe("unknown");
  expect(await ask("sess-crowded")).toBe("unknown");

  await t.run(async (ctx: any) => ctx.db.patch(ana, { staff: true }));
  await t.mutation(api.systemConfig.setVaultUnknownSession, { rule: "refuse", api_token: ANA_TOKEN });
  expect(await ask("sess-before-switch")).toBe("jx7ana1");
  for (const id of ["sess-shared", "sess-crowded"]) expect(await ask(id)).toMatch(/names a session codecast does not know/);

  // Ask first goes by the id the session holds now: the old one is refused like a read with no session, and asks nobody.
  await as(ana).mutation(api.secrets.setAskFirst, { ref: "stripe-test", ask_first: true });
  const decisions = () => t.run(async (ctx: any) => (await ctx.db.query("session_decisions").collect()).length);
  const none = await t.action(api.secrets.cliRead, { api_token: ANA_TOKEN, refs: ["stripe-test"], purpose: "run" });
  const old = await t.action(api.secrets.cliRead, { api_token: ANA_TOKEN, refs: ["stripe-test"], purpose: "run", conversation: "sess-before-switch" });
  expect(old.secrets).toBeUndefined();
  expect(old).toEqual(none);
  expect(await decisions()).toBe(0);
});

test("a session that ran without memory is in the trail by its id alone when an agent asks, and by its title for a person", async () => {
  const { t, as, ana, acme } = await seed();
  await as(ana).action(api.secrets.create, { name: "stripe-test", kind: "key", payload: { value: STRIPE }, team_id: acme });
  await t.run(async (ctx: any) => {
    const c = (await ctx.db.query("conversations").collect()).find((x: any) => x.short_id === "jx7ana1");
    await ctx.db.patch(c._id, { title: "Quiet work", no_memory: true });
  });
  await t.action(api.secrets.cliRead, { api_token: ANA_TOKEN, refs: ["stripe-test"], purpose: "run", conversation: "jx7ana1" });
  const named = async (extra: Record<string, unknown> = {}) => {
    const e = (await as(ana).query(api.secrets.events, { ref: "stripe-test", ...extra }))[0];
    return [e.session_short_id, e.session_title];
  };
  expect(await named()).toEqual(["jx7ana1", "Quiet work"]);
  expect(await named({ agent_read: true })).toEqual(["jx7ana1", undefined]);
});
