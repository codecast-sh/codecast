// Replacing the connection secrets key: reads fall back to the previous key,
// the pass moves everything stored to the current one without losing a value,
// and the check says when nothing needs the previous one.
import { afterEach, beforeEach, expect, setDefaultTimeout, spyOn, test } from "bun:test";
import schema from "./schema";
import { ANA_TOKEN, api, read, seed, useVaultTestEnv } from "./secrets.testkit";
import { decryptRefreshToken, encryptRefreshToken } from "./googleOAuth";
import { decryptModSecret, MOD_SECRET_HKDF_INFO } from "./modSecrets";
import { decryptSecret, encryptSecret } from "./lib/secretCrypto";
import { decryptConnectionSecret, encryptConnectionSecret, SIGNED_CONNECTION } from "./tokenConnectors";

setDefaultTimeout(60_000);
useVaultTestEnv();

const OLD = "old-deployment-key-0123456789abcdef";
const NEW = "new-deployment-key-fedcba9876543210";
const OAUTH = "an-oauth-client-secret";
const CUR = "CONNECTION_SECRETS_KEY";
const PREV = "CONNECTION_SECRETS_KEY_PREVIOUS";
const setKeys = (current: string, previous?: string) => {
  process.env[CUR] = current;
  if (previous === undefined) delete process.env[PREV];
  else process.env[PREV] = previous;
};
beforeEach(() => setKeys(OLD));
afterEach(() => { delete process.env[PREV]; });

const TABLES = ["secrets", "secret_versions", "secret_values", "mod_secrets", "app_installations", "issue_sync_sources"];
const dump = (t: any) => t.run(async (ctx: any) => Object.fromEntries(await Promise.all(TABLES.map(async (n) => [n, await ctx.db.query(n).collect()]))));
const run = (t: any, args: Record<string, unknown> = {}) => t.action(api.connectionKeyRotation.run, args);
const check = (t: any) => t.action(api.connectionKeyRotation.check, {});
const value = async (t: any, ref: string) => (await read(t, [ref])).secrets?.[0]?.payload ?? (await read(t, [ref]));

/** One of everything the key reaches, written under OLD. */
async function stocked() {
  const s = await seed();
  const { t, as, ana, acme } = s;
  await as(ana).action(api.secrets.create, { name: "fly", kind: "key", payload: { value: "fly-first-value-111" }, team_id: acme });
  await as(ana).action(api.secrets.rotate, { ref: "fly", payload: { value: "fly-second-value-222" } });
  await as(ana).action(api.secrets.create, { name: "bot", kind: "login", payload: { username: "bot", password: "bot-password-333" }, sites: ["github.com"], team_id: acme });
  const now = Date.now();
  const mine = { user_id: ana, team_id: acme, created_at: now, updated_at: now };
  const conn = { team_id: acme, connected_by: ana, granted_scopes: [], created_at: now, updated_at: now };
  const ids = await t.run(async (ctx: any) => {
    const ws = `team:${acme}`;
    // Rows from before secret_values: the ciphertext is inline.
    const legacy = await ctx.db.insert("secrets", { workspace: ws, team_id: acme, short_id: "sec-900", name: "legacy", kind: "key", status: "ready", value_enc: await encryptSecret({ value: "legacy-value-444" }, ws), created_by: ana, created_at: now, updated_at: now });
    await ctx.db.insert("secret_versions", { secret_id: legacy, workspace: ws, value_enc: await encryptSecret({ value: "legacy-kept-555" }, ws), rotated_at: now, rotated_by: ana, expires_at: now + 86_400_000 });
    const mod = await ctx.db.insert("mods", { ...mine, shared: true, name: "union", manifest: {}, code: "", rev: 1, version: 0, enabled: true });
    const modSecret = await ctx.db.insert("mod_secrets", { mod_id: mod, name: "UNION_KEY", value_enc: await encryptRefreshToken("mod-value-666", OLD, MOD_SECRET_HKDF_INFO), set_by: ana, updated_at: now });
    const kaneo = await ctx.db.insert("app_installations", { ...conn, provider: "kaneo", access_token_enc: await encryptConnectionSecret("kaneo-token-777", OLD), endpoint_enc: await encryptConnectionSecret(JSON.stringify({ base_url: "https://k.example" }), OLD) });
    await ctx.db.insert("app_installations", { ...conn, provider: "app", access_token_enc: SIGNED_CONNECTION });
    const linear = await ctx.db.insert("app_installations", { ...conn, provider: "linear", access_token_enc: await encryptRefreshToken("linear-token-888", OAUTH) });
    const project = await ctx.db.insert("projects", { ...mine, short_id: "pj-1", title: "P", status: "active", workspace: ws });
    const source = await ctx.db.insert("issue_sync_sources", { ...mine, project_id: project, provider: "kaneo", kind: "kaneo_project", external_id: "p1", name: "P", status: "active", auto_spawn: false, push_new_tasks: false, workspace: ws, webhook_secret_enc: await encryptConnectionSecret("hook-secret-999", OLD) });
    return { legacy, modSecret, kaneo, linear, source };
  });
  return { ...s, ids };
}
const PLAIN = ["fly-first", "fly-second", "bot-password", "legacy-value", "legacy-kept", "mod-value", "kaneo-token", "k.example", "hook-secret", "linear-token", OLD, NEW, "v1."];

/** Every stored value opens under the keys set now. */
async function opensAll(t: any, ids: any) {
  const db = await dump(t);
  const opened: string[] = [];
  for (const r of [...db.secret_values, ...db.secrets, ...db.secret_versions]) if (r.value_enc) opened.push(JSON.stringify(await decryptSecret(r.value_enc, r.workspace)));
  const row = (n: string, id: string) => db[n].find((r: any) => r._id === id);
  opened.push(String(await decryptModSecret(row("mod_secrets", ids.modSecret).value_enc)));
  const key = process.env[CUR]!;
  const kaneo = row("app_installations", ids.kaneo);
  for (const enc of [kaneo.access_token_enc, kaneo.endpoint_enc, row("issue_sync_sources", ids.source).webhook_secret_enc]) opened.push(String(await decryptConnectionSecret(enc, key)));
  return opened.sort();
}

test("replaced end to end: everything reads at each step, a dry run writes nothing, a second run changes nothing, and the old key can go", async () => {
  const { t, as, ana, acme, ids } = await stocked();
  const before = await opensAll(t, ids);
  expect(before.filter((v) => v === "null")).toEqual([]);

  // Staged: the new key is only readable. Then swapped.
  setKeys(OLD, NEW);
  expect(await opensAll(t, ids)).toEqual(before);
  expect(await check(t)).toMatchObject({ needs_previous: 0, unreadable: 0, safe_to_remove: true });
  setKeys(NEW, OLD);
  expect(await opensAll(t, ids)).toEqual(before);
  await as(ana).action(api.secrets.create, { name: "after", kind: "key", payload: { value: "after-value-000" }, team_id: acme });

  const stored = await dump(t);
  // 4 secret_values (one written after the swap), 2 inline values, 4 digests (one likewise), and 4 connection and mod fields.
  const dry = await run(t);
  expect(dry).toMatchObject({ dry: true, done: true, previous_key_set: true, counts: { total: 14, current: 2, moved: 12, unreadable: 0, changed: 0 } });
  expect(await dump(t)).toEqual(stored);
  expect(await check(t)).toMatchObject({ needs_previous: 12, safe_to_remove: false });

  const wet = await run(t, { dry: false });
  expect(wet.counts).toEqual(dry.counts);
  expect(wet.places).toEqual(dry.places);
  expect(await opensAll(t, ids)).toEqual([...before, '{"value":"after-value-000"}'].sort());
  const moved = await dump(t);
  // Only the ciphertexts and digests differ: no clock or version moved.
  const bare = (db: any) => JSON.stringify(db, (k, v) => (/_enc$|_digest$/.test(k) ? undefined : v));
  expect(bare(moved)).toBe(bare(stored));
  const linear = (db: any) => db.app_installations.find((r: any) => r._id === ids.linear);
  expect(linear(moved)).toEqual(linear(stored));
  expect(await decryptRefreshToken(linear(moved).access_token_enc, OAUTH)).toBe("linear-token-888");

  expect((await run(t, { dry: false })).counts).toEqual({ total: 14, current: 14, moved: 0, unreadable: 0, changed: 0 });
  expect(await dump(t)).toEqual(moved);
  expect(await check(t)).toMatchObject({ needs_previous: 0, unreadable: 0, safe_to_remove: true });

  setKeys(NEW);
  expect(await opensAll(t, ids)).toHaveLength(before.length + 1);
  expect(await opensAll(t, ids)).not.toContain("null");
  // A kept version restores to a readable value, and a digest still finds its value.
  await as(ana).action(api.secrets.restore, { ref: "fly" });
  expect(await value(t, "fly")).toEqual({ value: "fly-first-value-111" });
  expect(await as(ana).action(api.secretDigests.sameValue, { kind: "key", payload: { value: "fly-first-value-111" }, team_id: acme })).toMatchObject({ name: "fly" });

  for (const out of [dry, wet, await check(t)]) for (const s of PLAIN) expect(JSON.stringify(out)).not.toContain(s);
});

test("with no previous key set, another key's ciphertext stays unreadable, as before", async () => {
  const { t, ids } = await stocked();
  setKeys(NEW);
  expect(new Set(await opensAll(t, ids))).toEqual(new Set(["null"]));
  expect(await check(t)).toMatchObject({ previous_key_set: false, safe_to_remove: false });
  const stored = await dump(t);
  expect((await run(t, { dry: false })).counts).toMatchObject({ current: 0, moved: 0, unreadable: 12 });
  expect(await dump(t)).toEqual(stored);
  // A wrong previous key is no clean bill either.
  setKeys(NEW, "not-the-old-key");
  expect(await check(t)).toMatchObject({ needs_previous: 0, unreadable: 12, safe_to_remove: false });
});

test("undone by swapping the keys back and running the pass again", async () => {
  const { t, ids } = await stocked();
  const before = await opensAll(t, ids);
  setKeys(NEW, OLD);
  await run(t, { dry: false });
  setKeys(OLD, NEW);
  expect(await opensAll(t, ids)).toEqual(before);
  await run(t, { dry: false });
  setKeys(OLD);
  expect(await opensAll(t, ids)).toEqual(before);
});

test("a tampered row is counted unreadable and left byte for byte; the rest move", async () => {
  const { t, ids } = await stocked();
  const tampered = await t.run(async (ctx: any) => {
    const row = await ctx.db.get(ids.modSecret);
    const [v1, iv, ct] = row.value_enc.split(".");
    const enc = `${v1}.${iv}.${ct[0] === "A" ? "B" : "A"}${ct.slice(1)}`;
    await ctx.db.patch(row._id, { value_enc: enc });
    return enc;
  });
  setKeys(NEW, OLD);
  expect((await run(t, { dry: false })).counts).toEqual({ total: 12, current: 0, moved: 11, unreadable: 1, changed: 0 });
  expect((await dump(t)).mod_secrets[0].value_enc).toBe(tampered);
  expect(await check(t)).toMatchObject({ needs_previous: 0, unreadable: 1, safe_to_remove: false, places: { "mod_secrets.value_enc": { unreadable: 1 } } });
});

test("a value edited while the pass holds the old one is kept", async () => {
  const { t, ids } = await stocked();
  setKeys(NEW, OLD);
  // The edit lands between the pass reading the mod secret and writing it back.
  const edited = await encryptRefreshToken("mod-edited-value", NEW, MOD_SECRET_HKDF_INFO);
  const real = crypto.subtle.encrypt.bind(crypto.subtle);
  let edits = 0;
  const spy = spyOn(crypto.subtle, "encrypt").mockImplementation((async (alg: any, key: any, data: any) => {
    if (!edits && new TextDecoder().decode(data) === "mod-value-666") {
      edits++;
      await t.run(async (ctx: any) => ctx.db.patch(ids.modSecret, { value_enc: edited }));
    }
    return real(alg, key, data);
  }) as any);
  try {
    expect((await run(t, { dry: false })).counts).toEqual({ total: 12, current: 1, moved: 11, unreadable: 0, changed: 0 });
  } finally {
    spy.mockRestore();
  }
  expect(edits).toBe(1);
  expect((await dump(t)).mod_secrets[0].value_enc).toBe(edited);
  expect(await decryptModSecret(edited)).toBe("mod-edited-value");
});

test("a value whose copy under the new key does not read back the same is never written", async () => {
  const { t } = await stocked();
  setKeys(NEW, OLD);
  const stored = await dump(t);
  const real = crypto.subtle.encrypt.bind(crypto.subtle);
  const spy = spyOn(crypto.subtle, "encrypt").mockImplementation((async (alg: any, key: any, data: any) => real(alg, key, new Uint8Array([...data, 33]))) as any);
  try {
    const { counts } = await run(t, { dry: false });
    expect(counts.unreadable).toBe(9); // every ciphertext; the 3 digests are taken again
  } finally {
    spy.mockRestore();
  }
  const after = await dump(t);
  for (const n of TABLES) for (const [i, r] of after[n].entries()) for (const k of Object.keys(r)) if (k.endsWith("_enc")) expect(r[k]).toBe(stored[n][i][k]);
});

test("many pages, and a run cut short carries its counts into the next", async () => {
  const { t, ana, acme } = await seed();
  await t.run(async (ctx: any) => {
    const ws = `team:${acme}`;
    const secret = await ctx.db.insert("secrets", { workspace: ws, short_id: "sec-1", name: "many", kind: "key", status: "ready", created_by: ana, created_at: 1, updated_at: 1 });
    for (let i = 0; i < 20; i++) await ctx.db.insert("secret_values", { secret_id: secret, workspace: ws, value_enc: await encryptSecret({ value: `value-number-${i}` }, ws) });
  });
  setKeys(NEW, OLD);
  let clock = Date.now();
  const spy = spyOn(Date, "now").mockImplementation(() => (clock += 61_000));
  const legs: any[] = [];
  try {
    do legs.push(await run(t, { dry: false, ...(legs.length ? { resume: legs.at(-1).next } : {}) }));
    while (!legs.at(-1).done && legs.length < 30);
  } finally {
    spy.mockRestore();
  }
  expect(legs.length).toBeGreaterThan(3);
  expect(legs.at(-1).counts).toEqual({ total: 20, current: 0, moved: 20, unreadable: 0, changed: 0 });
  expect(await check(t)).toMatchObject({ needs_previous: 0, safe_to_remove: true });
});

test("before the pass, a digest under the previous key still names the same value and keeps its exposure mark", async () => {
  const { t, as, ana, acme } = await stocked();
  await t.run(async (ctx: any) => {
    const row = (await ctx.db.query("secrets").collect()).find((r: any) => r.name === "fly");
    await ctx.db.patch(row._id, { exposed_at: 5 });
  });
  setKeys(NEW, OLD);
  expect(await as(ana).action(api.secretDigests.sameValue, { kind: "key", payload: { value: "fly-second-value-222" }, team_id: acme })).toMatchObject({ name: "fly" });
  const fly = async () => (await dump(t)).secrets.find((r: any) => r.name === "fly");
  await as(ana).action(api.secrets.rotate, { ref: "fly", payload: { value: "fly-second-value-222" } });
  expect((await fly()).exposed_at).toBe(5);
  await as(ana).action(api.secrets.rotate, { ref: "fly", payload: { value: "fly-third-value" } });
  expect((await fly()).exposed_at).toBeUndefined();
  // A login merge reads the fields it keeps from a value under the previous key.
  await as(ana).action(api.secrets.rotate, { ref: "bot", payload: { password: "bot-password-new" } });
  expect(await value(t, "bot")).toMatchObject({ username: "bot", password: "bot-password-new" });
});

test("every encrypted or digest column is moved by the pass or named here as another key's", () => {
  const found: string[] = [];
  for (const [table, def] of Object.entries((schema as any).tables)) {
    const walk = (validator: any, path: string) => {
      for (const [k, f] of Object.entries<any>(validator?.fields ?? {})) {
        if (/_enc$|^value_digest$/.test(k)) found.push(`${path}.${k}`);
        else if (f.kind === "object") walk(f, `${path}.${k}`);
      }
    };
    walk((def as any).validator, table);
  }
  expect(found.sort()).toEqual([
    // Under each OAuth app's own client secret; a token connector's row has only the first and endpoint_enc.
    "app_installations.pending_replacement.access_token_enc", "app_installations.pending_replacement.refresh_token_enc", "app_installations.refresh_token_enc",
    "google_installations.access_token_enc", "google_installations.refresh_token_enc",
    // connectionKeyRotation.itemsOf
    "app_installations.access_token_enc", "app_installations.endpoint_enc", "issue_sync_sources.webhook_secret_enc", "mod_secrets.value_enc",
    "secret_values.value_enc", "secret_versions.value_digest", "secret_versions.value_enc", "secrets.value_digest", "secrets.value_enc",
  ].sort());
});
