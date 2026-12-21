// Asking again for a secret whose value stopped working: one name, renewed in place.
import { expect, setDefaultTimeout, test } from "bun:test";
import { formatVaultDeclined, parseVaultReady } from "@codecast/shared/contracts";
import { ANA_TOKEN, api, read, seed, useVaultTestEnv } from "./secrets.testkit";

setDefaultTimeout(60_000);
useVaultTestEnv();

const pending = (t: any) => t.run(async (ctx: any) => ctx.db.query("pending_messages").collect());

test("only --renew on a ready secret asks for a new value; a plain ask with a why is told it exists; a fill rotates it and wakes every asker", async () => {
  const { t, as, ana, ben, acme, conv } = await seed();
  await as(ana).action(api.secrets.create, { name: "fly-token", kind: "key", payload: { value: "fly-old-value-123456" }, team_id: acme });
  const other = await t.run(async (ctx: any) => ctx.db.insert("conversations", {
    user_id: ana, team_id: acme, agent_type: "claude_code", session_id: "sess-ana-2", short_id: "jx7ana2", title: "Restart electric",
    started_at: Date.now(), updated_at: Date.now(), message_count: 1, is_private: false, status: "active", project_path: "/repo",
  } as any));

  // A plain ask, why or not, stays the old answer, naming how to ask for a new value: a why says what it is for, not that it failed.
  expect(await t.mutation(api.secrets.request, { api_token: ANA_TOKEN, name: "fly-token", team_id: acme }))
    .toMatchObject({ exists: true, message: expect.stringMatching(/--renew/) });
  expect(await t.mutation(api.secrets.request, { api_token: ANA_TOKEN, name: "fly-token", why: "run the deploy", team_id: acme }))
    .toMatchObject({ exists: true });
  expect(await t.mutation(api.secrets.request, { api_token: ANA_TOKEN, name: "fly-token", renew: true, team_id: acme })).toMatchObject({ error: expect.stringMatching(/--why/) });

  const asked = await t.mutation(api.secrets.request, { api_token: ANA_TOKEN, name: "fly-token", renew: true, why: "401 from Fly for outreach-electric", conversation: "sess-ana-1", team_id: acme });
  expect(asked).toMatchObject({ requested: true, renewal: true });
  await t.mutation(api.secrets.request, { api_token: ANA_TOKEN, name: "fly-token", renew: true, why: "logs: unauthorized", conversation: "sess-ana-2", team_id: acme });
  const [row] = await as(ben).query(api.secrets.list, {});
  expect(row).toMatchObject({ status: "ready", renewal: { why: "logs: unauthorized", by_name: "Ana" } });
  // The old value keeps working meanwhile, and the people the session answers to hear about it.
  expect((await read(t, ["fly-token"])).secrets[0].payload).toEqual({ value: "fly-old-value-123456" });
  const notes = await t.run(async (ctx: any) => ctx.db.query("notifications").collect());
  expect(notes.some((n: any) => /needs a new fly-token/.test(n.message ?? ""))).toBe(true);

  // A fill is a rotate: the new value, the old one kept for restore, the renewal gone, both askers woken.
  expect(await as(ben).action(api.secrets.fulfill, { ref: "fly-token", payload: { value: "fly-new-value-654321" } })).toMatchObject({ delivered: true });
  expect((await read(t, ["fly-token"])).secrets[0].payload).toEqual({ value: "fly-new-value-654321" });
  const after = await as(ben).query(api.secrets.show, { ref: "fly-token" });
  expect(after.renewal).toBeUndefined();
  expect(after.version_count).toBe(1);
  const woken = await pending(t);
  expect(woken.map((p: any) => String(p.conversation_id)).sort()).toEqual([String(conv), String(other)].sort());
  expect(parseVaultReady(woken[0].content)).toMatchObject({ name: "fly-token" });
});

test("declining a renewal keeps the secret and its value, and tells the asker no", async () => {
  const { t, as, ana, ben, acme, conv } = await seed();
  await as(ana).action(api.secrets.create, { name: "railway-token", kind: "key", payload: { value: "rw-old-value-123456" }, team_id: acme });
  await t.mutation(api.secrets.request, { api_token: ANA_TOKEN, name: "railway-token", renew: true, why: "Not Authorized", conversation: "sess-ana-1", team_id: acme });
  expect(await as(ben).mutation(api.secrets.remove, { ref: "railway-token", only: "requested" })).toMatchObject({ removed: false, declined: true });
  const kept = await as(ben).query(api.secrets.show, { ref: "railway-token" });
  expect(kept).toMatchObject({ status: "ready" });
  expect(kept.renewal).toBeUndefined();
  expect((await read(t, ["railway-token"])).secrets[0].payload).toEqual({ value: "rw-old-value-123456" });
  const told = await pending(t);
  expect(told).toHaveLength(1);
  expect(told[0]).toMatchObject({ conversation_id: conv, content: formatVaultDeclined("railway-token") });
});

test("a renewal finds the secret in whichever workspace holds it, and never makes a second row", async () => {
  const { t, as, ana, acme } = await seed();
  await as(ana).action(api.secrets.create, { name: "own-token", kind: "key", payload: { value: "own-old-value-123456" }, personal: true });
  const asked = await t.mutation(api.secrets.request, { api_token: ANA_TOKEN, name: "own-token", renew: true, why: "401", conversation: "sess-ana-1", team_id: acme });
  expect(asked).toMatchObject({ renewal: true, workspace: `user:${ana}` });
  const rows = await t.run(async (ctx: any) => (await ctx.db.query("secrets").collect()).filter((r: any) => r.name === "own-token"));
  expect(rows).toHaveLength(1);
  expect(rows[0]).toMatchObject({ status: "ready", renewal: { why: "401" } });
  expect(await t.mutation(api.secrets.request, { api_token: ANA_TOKEN, name: "nope-token", renew: true, why: "401", team_id: acme })).toMatchObject({ error: expect.stringMatching(/No secret nope-token/) });
});
