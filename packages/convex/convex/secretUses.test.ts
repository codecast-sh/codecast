// A secret's use counters (lib/secretUses.ts): counted after the read, apart from the row every read loads.
import { expect, test } from "bun:test";
import { ANA_TOKEN, api, read, seed, tallyUses, useVaultTestEnv } from "./secrets.testkit";

useVaultTestEnv();

test("concurrent reads of one secret never write its row, and one later tally counts them all", async () => {
  const { t, as, ana, acme, conv } = await seed();
  await as(ana).action(api.secrets.create, { name: "plain", kind: "key", payload: { value: "plain-value-123456" }, team_id: acme });
  const before = await t.run(async (ctx: any) => (await ctx.db.query("secrets").first()));
  const got = await Promise.all(Array.from({ length: 5 }, () => t.action(api.secrets.cliRead, { api_token: ANA_TOKEN, refs: ["plain"], conversation: "jx7ana1", purpose: "get" })));
  for (const r of got) expect(r.secrets[0].payload).toEqual({ value: "plain-value-123456" });
  // The reads left the row as it was: concurrent reads have nothing to conflict on.
  expect(await t.run(async (ctx: any) => ctx.db.get(before._id))).toEqual(before);
  const id = before._id;
  // The read schedules nothing of its own: a count per read re-sent the Vault's list to every window about once a second.
  expect((await t.run(async (ctx: any) => ctx.db.system.query("_scheduled_functions").collect())).filter((f: any) => /tally/.test(f.name))).toEqual([]);
  expect(await tallyUses(t)).toBe(5);
  // The next pass reads back over the same reads, finds nothing new and writes nothing.
  expect(await tallyUses(t)).toBe(0);
  const uses = async () => t.run(async (ctx: any) => ctx.db.query("secret_uses").collect());
  expect(await uses()).toMatchObject([{ secret_id: id, use_count: 5, last_used_by_conversation: conv }]);
  // Counting leaves it as it was too: a count written there failed the reads running beside it.
  expect(await t.run(async (ctx: any) => ctx.db.get(id))).toEqual(before);
  // The tally above ran at once, where production stops USE_TALLY_SETTLE_MS short for reads to commit, so a
  // read in the same millisecond as the burst's last would sit at last_used_at and go uncounted.
  const tallied = (await uses())[0].last_used_at;
  while (Date.now() <= tallied) await new Promise((r) => setTimeout(r, 1));
  await read(t, ["plain"]);
  await tallyUses(t);
  expect((await as(ana).query(api.secrets.show, { ref: "plain" })).use_count).toBe(6);
  expect(await uses()).toHaveLength(1);
  // Deleting the secret takes its counters, and a later pass brings none back.
  await as(ana).mutation(api.secrets.remove, { ref: "plain" });
  expect(await tallyUses(t)).toBe(0);
  expect(await uses()).toEqual([]);
});

test("a secret counted on its own row before secret_uses shows those counts, and the next read adds to them", async () => {
  const { t, as, ana, acme, conv } = await seed();
  const made = await as(ana).action(api.secrets.create, { name: "plain", kind: "key", payload: { value: "plain-value-123456" }, team_id: acme });
  const at = Date.now() - 60_000;
  await t.run(async (ctx: any) => ctx.db.patch(ctx.db.normalizeId("secrets", made.id), { use_count: 41, last_used_at: at, last_used_by_conversation: conv }));
  expect(await as(ana).query(api.secrets.show, { ref: "plain" })).toMatchObject({ use_count: 41, last_used_at: at, last_used_by_conversation: String(conv) });
  await read(t, ["plain"]);
  await tallyUses(t);
  const [row] = await as(ana).query(api.secrets.list, {});
  expect(row.use_count).toBe(42);
  expect(row.last_used_at).toBeGreaterThan(at);
});

// A pass that only looked back a fixed time lost every read older than that, until the secret was read again.
test("reads left by missed passes are counted with their time and session, page by page, and never twice", async () => {
  const { t, as, ana, acme, conv } = await seed();
  await as(ana).action(api.secrets.create, { name: "plain", kind: "key", payload: { value: "plain-value-123456" }, team_id: acme });
  await as(ana).action(api.secrets.create, { name: "other", kind: "key", payload: { value: "other-value-123456" }, team_id: acme });
  const readPlain = () => t.action(api.secrets.cliRead, { api_token: ANA_TOKEN, refs: ["plain"], conversation: "jx7ana1", purpose: "get" });
  const show = (ref: string) => as(ana).query(api.secrets.show, { ref });
  const lastRead = async () => (await t.run(async (ctx: any) => ctx.db.query("secret_events").collect())).filter((e: any) => e.kind === "read").at(-1).at;
  const later = (min: number) => ({ through: Date.now() + min * 60_000 });
  // No pass has ever run, and the first comes 16 minutes after the read.
  await readPlain();
  expect(await t.mutation(api.secrets.tallyReads, later(16))).toBe(1);
  expect(await show("plain")).toMatchObject({ use_count: 1, last_used_at: await lastRead(), last_used_by_conversation: String(conv) });
  expect(await t.mutation(api.secrets.tallyReads, later(21))).toBe(0);
  // A day without a pass, then pages smaller than what is waiting.
  await new Promise((r) => setTimeout(r, 2));
  for (let i = 0; i < 4; i++) await readPlain();
  await read(t, ["other"]);
  let counted = 0;
  for (let i = 0; i < 4; i++) counted += await t.mutation(api.secrets.tallyReads, { ...later(24 * 60), page: 2 });
  await t.finishInProgressScheduledFunctions();
  expect((await show("plain")).use_count).toBe(5);
  expect((await show("other")).use_count).toBe(1);
  expect(counted).toBeLessThanOrEqual(5);
  expect(await t.mutation(api.secrets.tallyReads, later(24 * 60))).toBe(0);
  expect(await t.run(async (ctx: any) => (await ctx.db.query("secret_tally_state").collect()).length)).toBe(1);
});
