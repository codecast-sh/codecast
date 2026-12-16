// "Already saved as …": the same value under another name, found by its keyed digest.
import { expect, setDefaultTimeout, test } from "bun:test";
import { anyApi } from "convex/server";
import { CAT_TOKEN, api, seed, useVaultTestEnv } from "./secrets.testkit";

setDefaultTimeout(60_000);
useVaultTestEnv();
const internal = anyApi as any;

test("a value already stored in the workspace is found by name; another value, the row itself and another team's copy are not", async () => {
  const { t, as, ana, ben, cat, acme, beta } = await seed();
  const made = await as(ana).action(api.secrets.create, { name: "fly-token", kind: "key", payload: { value: "fly-same-value-123456" }, team_id: acme });
  const same = (who: string, value: string, extra: Record<string, unknown> = {}) => as(who).action(api.secretDigests.sameValue, { kind: "key", payload: { value }, team_id: acme, ...extra });

  expect(await same(ben, "fly-same-value-123456")).toEqual({ name: "fly-token", short_id: made.short_id });
  expect(await same(ben, "  fly-same-value-123456  ")).toEqual({ name: "fly-token", short_id: made.short_id });
  expect(await same(ben, "fly-other-value-654321")).toBeNull();
  expect(await same(ben, "fly-same-value-123456", { except: made.id })).toBeNull();
  // Cat is in Beta only: Acme's values are not hers to probe.
  await expect(as(cat).action(api.secretDigests.sameValue, { kind: "key", payload: { value: "fly-same-value-123456" }, team_id: acme })).rejects.toThrow();
  expect(await as(cat).action(api.secretDigests.sameValue, { kind: "key", payload: { value: "fly-same-value-123456" }, team_id: beta })).toBeNull();
  // An agent's api token gets no answer: the probe is a person's signed-in page only.
  await expect(t.action(api.secretDigests.sameValue, { api_token: CAT_TOKEN, kind: "key", payload: { value: "fly-same-value-123456" }, team_id: beta } as any)).rejects.toThrow();

  // A rotate moves the digest with the value.
  await as(ana).action(api.secrets.rotate, { ref: "fly-token", payload: { value: "fly-rotated-value-777" } });
  expect(await same(ben, "fly-same-value-123456")).toBeNull();
  expect(await same(ben, "fly-rotated-value-777")).toMatchObject({ name: "fly-token" });
  // A login is the same when its username and password both are.
  await as(ana).action(api.secrets.create, { name: "gh-bot", kind: "login", payload: { username: "bot", password: "pw-bot-secret-1" }, sites: ["github.com"], team_id: acme });
  expect(await as(ben).action(api.secretDigests.sameValue, { kind: "login", payload: { username: "bot", password: "pw-bot-secret-1" }, team_id: acme })).toMatchObject({ name: "gh-bot" });
  expect(await as(ben).action(api.secretDigests.sameValue, { kind: "login", payload: { username: "other", password: "pw-bot-secret-1" }, team_id: acme })).toBeNull();
  // A key a registry owns (a shared MCP server's) is never named: the Vault does not list it.
  const owned = await as(ana).action(api.secrets.create, { name: "mcp-owned", kind: "key", payload: { value: "mcp-owned-value-4242" }, team_id: acme });
  await t.run(async (ctx: any) => ctx.db.patch(ctx.db.normalizeId("secrets", owned.id), { managed_by: "mcp_server" }));
  expect(await same(ben, "mcp-owned-value-4242")).toBeNull();
  // Behind Ask first or Touch ID, a value is confirmed only by a gated reveal.
  for (const [i, guard] of [{ ask_first: true }, { touch_id: true }].entries()) {
    const gated = await as(ana).action(api.secrets.create, { name: `gated-${i}`, kind: "key", payload: { value: `gated-value-${i}-424242` }, team_id: acme });
    await t.run(async (ctx: any) => ctx.db.patch(ctx.db.normalizeId("secrets", gated.id), guard));
    expect(await same(ben, `gated-value-${i}-424242`)).toBeNull();
  }
});

test("the backfill gives a value stored before digests one, counts in a dry run, and leaves a second run nothing to do", async () => {
  const { t, as, ana, acme } = await seed();
  const made = await as(ana).action(api.secrets.create, { name: "old-key", kind: "key", payload: { value: "old-value-1234567890" }, team_id: acme });
  await t.run(async (ctx: any) => ctx.db.patch(ctx.db.normalizeId("secrets", made.id), { value_digest: undefined }));
  expect(await as(ana).action(api.secretDigests.sameValue, { kind: "key", payload: { value: "old-value-1234567890" }, team_id: acme })).toBeNull();

  expect(await t.action(internal.secretDigests.run, {})).toMatchObject({ missing: 1, set: 0, undecryptable: 0, done: true });
  expect(await t.action(internal.secretDigests.run, { dry: false })).toMatchObject({ missing: 1, set: 1, done: true });
  expect(await as(ana).action(api.secretDigests.sameValue, { kind: "key", payload: { value: "old-value-1234567890" }, team_id: acme })).toMatchObject({ name: "old-key" });
  expect(await t.action(internal.secretDigests.run, { dry: false })).toMatchObject({ missing: 0, set: 0 });
});
