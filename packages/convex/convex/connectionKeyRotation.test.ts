// Replacing the connection secrets key: reads fall back to the previous key,
// the pass moves everything stored to the current one without losing a value,
// and the check says when nothing needs the previous one.
import { generateKeyPairSync } from "node:crypto";
import { connectionEnc, vaultEnc, whiskDec, whiskEnc } from "./credentials.testkit";
import { afterEach, beforeEach, describe, expect, setDefaultTimeout, spyOn, test } from "bun:test";
import schema from "./schema";
import { decryptSecret, sealRowOf } from "./lib/secretCrypto";
import { ANA_TOKEN, api, read, seed, useVaultTestEnv } from "./secrets.testkit";
import { decryptRefreshToken, encryptRefreshToken } from "./googleOAuth";
import { fakeKms, type FakeKms } from "./keyService.testkit";
import { forgetDataKeys, openOr, openToken } from "./lib/sealed";
import { connectionPlace, githubInstallationPlace, githubUserPlace, googlePlace, modSecretPlace, slackBotPlace, slackUserPlace, webhookSecretPlace } from "./lib/sealedPlaces";
import { singleFlightRefresh, stampOf } from "./lib/tokenRefresh";
import { decryptModSecret, MOD_SECRET_HKDF_INFO } from "./modSecrets";
import { openWhiskToken } from "./whisk";
import { decryptConnectionSecret, SIGNED_CONNECTION } from "./tokenConnectors";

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
    const legacy = await ctx.db.insert("secrets", { workspace: ws, team_id: acme, short_id: "sec-900", name: "legacy", kind: "key", status: "ready", value_enc: await vaultEnc({ value: "legacy-value-444" }, ws), created_by: ana, created_at: now, updated_at: now });
    await ctx.db.insert("secret_versions", { secret_id: legacy, workspace: ws, value_enc: await vaultEnc({ value: "legacy-kept-555" }, ws), rotated_at: now, rotated_by: ana, expires_at: now + 86_400_000 });
    const mod = await ctx.db.insert("mods", { ...mine, shared: true, name: "union", manifest: {}, code: "", rev: 1, version: 0, enabled: true });
    const modSecret = await ctx.db.insert("mod_secrets", { mod_id: mod, name: "UNION_KEY", value_enc: await encryptRefreshToken("mod-value-666", OLD, MOD_SECRET_HKDF_INFO), set_by: ana, updated_at: now });
    const kaneo = await ctx.db.insert("app_installations", { ...conn, provider: "kaneo", access_token_enc: await connectionEnc("kaneo-token-777", OLD), endpoint_enc: await connectionEnc(JSON.stringify({ base_url: "https://k.example" }), OLD) });
    await ctx.db.insert("app_installations", { ...conn, provider: "app", access_token_enc: SIGNED_CONNECTION });
    const linear = await ctx.db.insert("app_installations", { ...conn, provider: "linear", access_token_enc: await encryptRefreshToken("linear-token-888", OAUTH) });
    const project = await ctx.db.insert("projects", { ...mine, short_id: "pj-1", title: "P", status: "active", workspace: ws });
    const source = await ctx.db.insert("issue_sync_sources", { ...mine, project_id: project, provider: "kaneo", kind: "kaneo_project", external_id: "p1", name: "P", status: "active", auto_spawn: false, push_new_tasks: false, workspace: ws, webhook_secret_enc: await connectionEnc("hook-secret-999", OLD) });
    return { legacy, modSecret, kaneo, linear, source };
  });
  return { ...s, ids };
}
const PLAIN = ["fly-first", "fly-second", "bot-password", "legacy-value", "legacy-kept", "mod-value", "kaneo-token", "k.example", "hook-secret", "linear-token", OLD, NEW, "v1."];

/** Every stored value opens under the keys set now. */
async function opensAll(t: any, ids: any) {
  const db = await dump(t);
  const opened: string[] = [];
  const sealRow = (id: string) => sealRowOf(db.secrets.find((r: any) => r._id === id));
  for (const r of [...db.secret_values, ...db.secrets, ...db.secret_versions]) if (r.value_enc) opened.push(JSON.stringify(await decryptSecret(r.value_enc, r.workspace, sealRow(r.secret_id ?? r._id))));
  const row = (n: string, id: string) => db[n].find((r: any) => r._id === id);
  opened.push(String(await decryptModSecret(row("mod_secrets", ids.modSecret).value_enc, modSecretPlace(String(row("mod_secrets", ids.modSecret).mod_id), "UNION_KEY"))));
  const kaneo = row("app_installations", ids.kaneo);
  for (const field of ["access_token_enc", "endpoint_enc"] as const) opened.push(String(await decryptConnectionSecret(kaneo[field], connectionPlace("kaneo", kaneo, field))));
  opened.push(String(await decryptConnectionSecret(row("issue_sync_sources", ids.source).webhook_secret_enc, webhookSecretPlace(ids.source))));
  return opened.sort();
}

test("replaced end to end: everything reads at each step, a dry run writes nothing, a second run changes nothing, and the old key can go", async () => {
  const { t, as, ana, acme, ids } = await stocked();
  const before = await opensAll(t, ids);
  expect(before.filter((v) => v === "null")).toEqual([]);

  // Staged: the new key is only readable. Then swapped.
  setKeys(OLD, NEW);
  expect(await opensAll(t, ids)).toEqual(before);
  expect(await check(t)).toMatchObject({ needs_older: 0, unreadable: 0, safe_to_remove: true });
  setKeys(NEW, OLD);
  expect(await opensAll(t, ids)).toEqual(before);
  await as(ana).action(api.secrets.create, { name: "after", kind: "key", payload: { value: "after-value-000" }, team_id: acme });

  const stored = await dump(t);
  // 4 secret_values (one written after the swap), 2 inline values, 4 digests (one likewise), and 4 connection and mod fields.
  const dry = await run(t);
  expect(dry).toMatchObject({ dry: true, done: true, previous_key_set: true, counts: { total: 14, current: 2, moved: 12, unreadable: 0, dead: 0, changed: 0 } });
  expect(await dump(t)).toEqual(stored);
  expect(await check(t)).toMatchObject({ needs_older: 12, safe_to_remove: false });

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

  expect((await run(t, { dry: false })).counts).toEqual({ total: 14, current: 14, moved: 0, unreadable: 0, dead: 0, changed: 0 });
  expect(await dump(t)).toEqual(moved);
  expect(await check(t)).toMatchObject({ needs_older: 0, unreadable: 0, safe_to_remove: true });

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
  expect(await check(t)).toMatchObject({ needs_older: 0, unreadable: 12, safe_to_remove: false });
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
  expect((await run(t, { dry: false })).counts).toEqual({ total: 12, current: 0, moved: 11, unreadable: 1, dead: 0, changed: 0 });
  expect((await dump(t)).mod_secrets[0].value_enc).toBe(tampered);
  expect(await check(t)).toMatchObject({ needs_older: 0, unreadable: 1, safe_to_remove: false, places: { "mod_secrets.value_enc": { unreadable: 1 } } });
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
    expect((await run(t, { dry: false })).counts).toEqual({ total: 12, current: 1, moved: 11, unreadable: 0, dead: 0, changed: 0 });
  } finally {
    spy.mockRestore();
  }
  expect(edits).toBe(1);
  expect((await dump(t)).mod_secrets[0].value_enc).toBe(edited);
  expect(await decryptModSecret(edited, modSecretPlace("", ""))).toBe("mod-edited-value");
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
    for (let i = 0; i < 20; i++) await ctx.db.insert("secret_values", { secret_id: secret, workspace: ws, value_enc: await vaultEnc({ value: `value-number-${i}` }, ws) });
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
  expect(legs.at(-1).counts).toEqual({ total: 20, current: 0, moved: 20, unreadable: 0, dead: 0, changed: 0 });
  expect(await check(t)).toMatchObject({ needs_older: 0, safe_to_remove: true });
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

/** Everything a deployment stores, as it was written before the sealed format. */
async function stockedAll() {
  const s = await stocked();
  const { t, ana, acme } = s;
  const now = Date.now();
  process.env.LINEAR_OAUTH_CLIENT_ID = process.env.GOOGLE_OAUTH_CLIENT_ID = "id";
  process.env.LINEAR_OAUTH_CLIENT_SECRET = process.env.GOOGLE_OAUTH_CLIENT_SECRET = process.env.WHISK_APP_SECRET_CODECAST = OAUTH;
  process.env.WHISK_CONVEX_URL = "https://whisk.example.test";
  const more = await t.run(async (ctx: any) => {
    await ctx.db.patch(s.ids.linear, {
      refresh_token_enc: await encryptRefreshToken("linear-refresh-aaa", OAUTH),
      pending_replacement: { confirm_hash: "h", initiated_by: ana, expires_at: now, access_token_enc: await encryptRefreshToken("linear-staged-bbb", OAUTH), granted_scopes: [], connected_by: ana, created_at: now },
    });
    const google = await ctx.db.insert("google_installations", { scope_user_id: ana, email: "ana@example.test", refresh_token_enc: await encryptRefreshToken("google-refresh-ccc", OAUTH), access_token_enc: await encryptRefreshToken("google-access-ddd", OAUTH), granted_scopes: [], created_at: now, updated_at: now });
    await ctx.db.insert("app_installations", { provider: "whisk", scope_user_id: ana, connected_by: ana, granted_scopes: [], created_at: now, updated_at: now, access_token_enc: await whiskEnc("whisk-token-jjj", OAUTH) });
    const slack = await ctx.db.insert("slack_installations", { workspace_id: "T1", bot_user_id: "B", bot_token: "slack-bot-eee", team_id: acme, installed_by: ana, created_at: now, updated_at: now });
    await ctx.db.insert("slack_user_tokens", { installation_id: slack, workspace_id: "T1", user_id: ana, slack_user_id: "U1", token: "slack-person-fff", created_at: now, updated_at: now });
    await ctx.db.insert("github_installation_tokens", { installation_id: 5, token: "github-app-ggg", expires_at: now, created_at: now });
    await ctx.db.insert("github_installation_tokens", { installation_id: 5, repository: "o/r", token: "github-repo-hhh", expires_at: now, created_at: now });
    await ctx.db.patch(ana, { github_id: "7", github_access_token: "github-person-iii" });
    return { google };
  });
  return { ...s, ids: { ...s.ids, ...more } };
}
const TOKENS = ["linear-token-888", "linear-refresh-aaa", "linear-staged-bbb", "google-refresh-ccc", "google-access-ddd", "slack-bot-eee", "slack-person-fff", "github-app-ggg", "github-repo-hhh", "github-person-iii", "whisk-token-jjj"];
const ALL = [...TABLES, "google_installations", "slack_installations", "slack_user_tokens", "github_installation_tokens", "users", "data_keys"];
const dumpAll = (t: any) => t.run(async (ctx: any) => Object.fromEntries(await Promise.all(ALL.map(async (n) => [n, await ctx.db.query(n).collect()]))));
/** Each token as its own reader opens it. */
async function tokensOf(t: any) {
  const db = await dumpAll(t);
  const linear = db.app_installations.find((r: any) => r.provider === "linear");
  const whisk = db.app_installations.find((r: any) => r.provider === "whisk");
  const g = db.google_installations[0];
  const open = (enc: string, place: any) => openOr(enc, place, () => decryptRefreshToken(enc, OAUTH));
  return [
    await open(linear.access_token_enc, connectionPlace("linear", linear, "access_token_enc")),
    await open(linear.refresh_token_enc, connectionPlace("linear", linear, "refresh_token_enc")),
    await open(linear.pending_replacement.access_token_enc, connectionPlace("linear", linear, "access_token_enc")),
    await open(g.refresh_token_enc, googlePlace(g.scope_user_id, g.email, "refresh_token_enc")),
    await open(g.access_token_enc, googlePlace(g.scope_user_id, g.email, "access_token_enc")),
    await openToken(db.slack_installations[0].bot_token, slackBotPlace("T1")),
    await openToken(db.slack_user_tokens[0].token, slackUserPlace("T1", "U1")),
    ...(await Promise.all(db.github_installation_tokens.map((r: any) => openToken(r.token, githubInstallationPlace(5, r.repository))))),
    await openToken(db.users.find((u: any) => u.github_id === "7").github_access_token, githubUserPlace("7")),
    await openWhiskToken(whisk.access_token_enc, whisk.scope_user_id),
  ];
}

// A base64 part of a legacy value can itself end in k1 before the separator.
const keyServiceValue = /(^|[^A-Za-z0-9+\/=_-])k1\./;

test("recognizes a value boundary even inside serialized JSON", () => {
  expect("k1.a.b.c.d").toMatch(keyServiceValue);
  expect(JSON.stringify({ nested: JSON.stringify({ value: "k1.a.b.c.d" }) })).toMatch(keyServiceValue);
  expect(JSON.stringify({ value: "v1.abk1.cd" })).not.toMatch(keyServiceValue);
});

describe("into the key service", () => {
  let kms: FakeKms | undefined;
  afterEach(() => {
    kms?.restore();
    kms = undefined;
    for (const k of ["LINEAR_OAUTH_CLIENT_ID", "LINEAR_OAUTH_CLIENT_SECRET", "GOOGLE_OAUTH_CLIENT_ID", "GOOGLE_OAUTH_CLIENT_SECRET", "WHISK_APP_SECRET_CODECAST", "WHISK_CONVEX_URL"]) delete process.env[k];
  });
  const switchOn = () => { kms = fakeKms(); process.env[CUR] = OLD; };

  test("everything reads at each step, a dry run writes nothing, and afterwards nothing needs the old key", async () => {
    const { t, as, ana, acme, ids } = await stockedAll();
    const before = await opensAll(t, ids);
    expect(await tokensOf(t)).toEqual(TOKENS);
    // Before the switch these are as a write leaves them: only what the deployment key holds is counted.
    expect(await check(t)).toMatchObject({ target: "legacy", needs_older: 0, places: { "app_installations.access_token_enc": { total: 1 } } });

    switchOn();
    expect(await opensAll(t, ids)).toEqual(before);
    expect(await tokensOf(t)).toEqual(TOKENS);
    const stored = await dumpAll(t);
    const dry = await run(t);
    expect(dry).toMatchObject({ target: "kms", dry: true, done: true, counts: { total: 23, current: 0, moved: 23, unreadable: 0, dead: 0, changed: 0 } });
    expect(await dumpAll(t)).toEqual(stored);
    expect(await check(t)).toMatchObject({ needs_older: 23, safe_to_remove: false });
    expect(await dumpAll(t)).toEqual(stored);

    // Recovery can be configured after both previews, before the first real write.
    const { publicKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
    process.env.VAULT_RECOVERY_PUBLIC_KEY = publicKey.export({ type: "spki", format: "pem" }).toString();
    const wet = await run(t, { dry: false });
    expect(wet.counts).toEqual(dry.counts);
    const moved = await dumpAll(t);
    expect(moved.data_keys.length).toBeGreaterThan(0);
    for (const key of moved.data_keys) expect(key.recovery).toBeTruthy();
    for (const plain of [...TOKENS, "\"v1.", ...kms!.plain, ...kms!.plain.map((p) => Buffer.from(p, "base64").toString("base64url"))]) expect(JSON.stringify(moved)).not.toContain(plain);
    expect((await run(t, { dry: false })).counts).toMatchObject({ total: 23, current: 23, moved: 0 });
    expect(await dumpAll(t)).toEqual(moved);
    expect(await check(t)).toMatchObject({ needs_older: 0, unreadable: 0, safe_to_remove: true });

    // The old key and the apps' own secrets open nothing any more, and are not needed.
    delete process.env[CUR];
    forgetDataKeys();
    expect(await opensAll(t, ids)).toEqual(before);
    expect(await tokensOf(t)).toEqual(TOKENS);
    await as(ana).action(api.secrets.restore, { ref: "fly" });
    expect(await value(t, "fly")).toEqual({ value: "fly-first-value-111" });
    expect(await as(ana).action(api.secretDigests.sameValue, { kind: "key", payload: { value: "fly-first-value-111" }, team_id: acme })).toMatchObject({ name: "fly" });
    for (const out of [dry, wet]) for (const s of [...PLAIN, ...TOKENS, "k1."]) expect(JSON.stringify(out)).not.toContain(s);
  });

  test("the check before the switch says whether the key service works from here", async () => {
    const { t } = await seed();
    const ask = () => t.action(api.connectionKeyRotation.keyServiceCheck, {});
    expect(await ask()).toMatchObject({ ok: false, reason: expect.stringContaining("VAULT_KMS_KEY_ARN") });
    switchOn();
    delete process.env.VAULT_KEY_SOURCE;
    expect(await ask()).toEqual({ ok: true, checked: ["vault", "sign-in"] });
    kms!.fail = () => new Response(JSON.stringify({ __type: "AccessDeniedException" }), { status: 400 });
    expect(await ask()).toMatchObject({ ok: false, reason: expect.stringContaining("AccessDeniedException") });
    expect((await dumpAll(t)).data_keys).toEqual([]);
  });

  test("a sealed value copied onto another row, field or workspace does not open", async () => {
    const { t, as, ana, acme } = await stockedAll();
    switchOn();
    await run(t, { dry: false });
    await t.run(async (ctx: any) => {
      const [fly, bot] = ["fly", "bot"].map((name) => ctx.db.query("secrets").collect().then((rows: any[]) => rows.find((r) => r.name === name)));
      const from = await ctx.db.get((await fly).value_id);
      await ctx.db.patch((await bot).value_id, { value_enc: from.value_enc });
    });
    expect(JSON.stringify(await value(t, "bot"))).not.toContain("fly-second");
    expect(await value(t, "fly")).toEqual({ value: "fly-second-value-222" });
    expect(await check(t)).toMatchObject({ safe_to_remove: false });
    void as; void ana; void acme;
  });

  test("a key service that stops answering stops the run; what moved stays moved and the rest still reads", async () => {
    const { t, ids } = await stockedAll();
    const before = await opensAll(t, ids);
    switchOn();
    let left = 3;
    const real = kms!.calls.push.bind(kms!.calls);
    kms!.calls.push = (...c: any[]) => { if (!left--) kms!.fail = () => new Response(JSON.stringify({ __type: "AccessDeniedException" }), { status: 400 }); return real(...c); };
    await expect(run(t, { dry: false })).rejects.toThrow("key service");
    kms!.fail = undefined;
    kms!.calls.push = real;
    expect(await opensAll(t, ids)).toEqual(before);
    expect(await tokensOf(t)).toEqual(TOKENS);
    await run(t, { dry: false });
    expect(await check(t)).toMatchObject({ safe_to_remove: true });
  });

  test("a sign-in being refreshed is left alone, so the refresh can store its new pair; a later run moves it", async () => {
    const { t, ids } = await stockedAll();
    switchOn();
    const lease = { refresh_lease_id: "l", refresh_lease_until: Date.now() - 60_000 }; // lapsed, but its action may still finish
    await t.run((ctx: any) => ctx.db.patch(ids.google, lease));
    const row = () => t.run((ctx: any) => ctx.db.get(ids.google));
    const held: any = await row();
    expect((await run(t, { dry: false })).counts).toMatchObject({ changed: 2, moved: 21 });
    expect(await row()).toEqual(held);
    const access = "k1.a.b.c.d";
    expect(await t.mutation(api.googleOAuth.writeRefreshOutcome, { installation_id: ids.google, lease: "l", expected_enc: stampOf(held), access_token_enc: access })).toEqual({ ok: true });
    await t.run((ctx: any) => ctx.db.patch(ids.google, { access_token_enc: undefined }));
    expect((await run(t, { dry: false })).counts).toMatchObject({ changed: 0, moved: 1 });
  });

  test("a sign-in its own app no longer opens is counted apart and does not hold the old key", async () => {
    const { t } = await stockedAll();
    switchOn();
    process.env.GOOGLE_OAUTH_CLIENT_SECRET = "replaced-since";
    expect((await run(t, { dry: false })).counts).toMatchObject({ dead: 2, unreadable: 0, moved: 21 });
    expect(await check(t)).toMatchObject({ safe_to_remove: true });
  });

  test("undone: with the setting off again everything reads, and a run writes the old formats back", async () => {
    const { t, ids } = await stockedAll();
    const before = await opensAll(t, ids);
    switchOn();
    await run(t, { dry: false });
    delete process.env.VAULT_KEY_SOURCE;
    expect(await opensAll(t, ids)).toEqual(before);
    expect(await tokensOf(t)).toEqual(TOKENS);
    await run(t, { dry: false });
    kms!.restore();
    kms = undefined;
    setKeys(OLD);
    expect(JSON.stringify(await dumpAll(t).then(({ data_keys, ...db }: any) => db))).not.toMatch(keyServiceValue);
    expect(await opensAll(t, ids)).toEqual(before);
    expect(await tokensOf(t)).toEqual(TOKENS);
  });

  test("a deployment without a key service gets the sealed format under its own key", async () => {
    const { t, ids } = await stockedAll();
    const before = await opensAll(t, ids);
    process.env.VAULT_KEY_SOURCE = "env";
    try {
      expect((await run(t, { dry: false })).counts).toMatchObject({ total: 23, moved: 23 });
      expect(await opensAll(t, ids)).toEqual(before);
      expect(await tokensOf(t)).toEqual(TOKENS);
      expect(JSON.stringify(await dumpAll(t))).not.toContain("slack-bot-eee");
      // Its key is replaced the way it always was.
      setKeys(NEW, OLD);
      expect((await run(t, { dry: false })).counts).toMatchObject({ total: 23, moved: 23 });
      expect(await check(t)).toMatchObject({ target: "env", safe_to_remove: true });
      setKeys(NEW);
      expect(await opensAll(t, ids)).toEqual(before);
    } finally {
      delete process.env.VAULT_KEY_SOURCE;
    }
  });
});

describe("an app's own secret, replaced", () => {
  const APP_NEW = "an-oauth-client-secret-made-since";
  const APPS = ["GOOGLE_OAUTH_CLIENT_SECRET", "LINEAR_OAUTH_CLIENT_SECRET", "WHISK_APP_SECRET_CODECAST"] as const;
  const swap = (names: readonly string[] = APPS, current = APP_NEW, previous = OAUTH) => {
    for (const n of names) {
      process.env[n] = current;
      process.env[`${n}_PREVIOUS`] = previous;
    }
  };
  afterEach(() => { for (const n of APPS) delete process.env[`${n}_PREVIOUS`]; });

  /** The six tokens under an app's own secret, opened under `secret` alone. */
  async function appTokens(t: any, secret: string) {
    const db = await dumpAll(t);
    const linear = db.app_installations.find((r: any) => r.provider === "linear");
    const g = db.google_installations[0];
    return [
      ...(await Promise.all([linear.access_token_enc, linear.refresh_token_enc, linear.pending_replacement.access_token_enc, g.refresh_token_enc, g.access_token_enc].map((enc) => decryptRefreshToken(enc, secret)))),
      await whiskDec(db.app_installations.find((r: any) => r.provider === "whisk").access_token_enc, secret),
    ];
  }
  const TOKENS_OF_APPS = ["linear-token-888", "linear-refresh-aaa", "linear-staged-bbb", "google-refresh-ccc", "google-access-ddd", "whisk-token-jjj"];
  const NONE = TOKENS_OF_APPS.map(() => null);

  test("a dry run writes nothing, a run moves every sign-in to the current secret, a second moves none, and the previous one can go", async () => {
    const { t, ids } = await stockedAll();
    const others = await opensAll(t, ids);
    const idle = await run(t);
    expect(idle).toMatchObject({ replacing_apps: [], counts: { total: 12, current: 12 } });
    // Staged: the new secret is only readable, and everything is still as a write makes it.
    swap(APPS, OAUTH, APP_NEW);
    expect(await run(t)).toMatchObject({ replacing_apps: ["google", "whisk", "linear"], counts: { total: 18, current: 18, dead: 0 } });

    swap();
    const stored = await dumpAll(t);
    const dry = await run(t);
    expect(dry).toMatchObject({ dry: true, done: true, counts: { total: 18, current: 12, moved: 6, unreadable: 0, dead: 0, changed: 0 } });
    expect(await dumpAll(t)).toEqual(stored);
    expect(await check(t)).toMatchObject({ needs_older: 6, safe_to_remove: false });

    const wet = await run(t, { dry: false });
    expect(wet.counts).toEqual(dry.counts);
    expect(wet.places).toEqual(dry.places);
    expect(await appTokens(t, APP_NEW)).toEqual(TOKENS_OF_APPS);
    expect(await appTokens(t, OAUTH)).toEqual(NONE);
    const moved = await dumpAll(t);
    const bare = (db: any) => JSON.stringify(db, (k, v) => (/_enc$/.test(k) ? undefined : v));
    expect(bare(moved)).toBe(bare(stored));

    expect((await run(t, { dry: false })).counts).toEqual({ total: 18, current: 18, moved: 0, unreadable: 0, dead: 0, changed: 0 });
    expect(await dumpAll(t)).toEqual(moved);
    expect(await check(t)).toMatchObject({ needs_older: 0, unreadable: 0 });
    for (const n of APPS) delete process.env[`${n}_PREVIOUS`];
    expect(await appTokens(t, APP_NEW)).toEqual(TOKENS_OF_APPS);
    expect(await opensAll(t, ids)).toEqual(others);
    for (const out of [dry, wet]) for (const s of [...TOKENS, OAUTH, APP_NEW, "ana@", "v1."]) expect(JSON.stringify(out)).not.toContain(s);
  });

  test("one app's secret touches no other app's sign-ins", async () => {
    const { t } = await stockedAll();
    swap(["GOOGLE_OAUTH_CLIENT_SECRET"]);
    expect(await run(t, { dry: false })).toMatchObject({ replacing_apps: ["google"], counts: { total: 14, moved: 2, current: 12 } });
    expect(await appTokens(t, OAUTH)).toEqual(["linear-token-888", "linear-refresh-aaa", "linear-staged-bbb", null, null, "whisk-token-jjj"]);
  });

  test("a wrong previous secret is counted dead and writes nothing", async () => {
    const { t } = await stockedAll();
    swap(APPS, APP_NEW, "not-the-old-secret");
    const stored = await dumpAll(t);
    expect((await run(t, { dry: false })).counts).toMatchObject({ dead: 6, moved: 0, current: 12 });
    expect(await dumpAll(t)).toEqual(stored);
  });

  test("a sign-in being refreshed is left for a later run", async () => {
    const { t, ids } = await stockedAll();
    swap();
    await t.run((ctx: any) => ctx.db.patch(ids.google, { refresh_lease_id: "l", refresh_lease_until: Date.now() - 60_000 }));
    expect((await run(t, { dry: false })).counts).toMatchObject({ changed: 2, moved: 4 });
    await t.run((ctx: any) => ctx.db.patch(ids.google, { refresh_lease_id: undefined, refresh_lease_until: undefined }));
    expect((await run(t, { dry: false })).counts).toMatchObject({ changed: 0, moved: 2 });
  });

  describe("between a refresh's read and its claim", () => {
    /** One caller's refresh of the Google sign-in over the real row; `beforeClaim` runs between its first read and its first claim. */
    async function refreshing(access_expires_at: number, force: boolean, beforeClaim: (again: () => Promise<unknown>, t: any) => Promise<unknown>) {
      const { t, ids, ana } = await stockedAll();
      swap();
      await t.run((ctx: any) => ctx.db.patch(ids.google, { access_expires_at }));
      const spent: string[] = [];
      const refresh = (meanwhile?: () => Promise<unknown>) => singleFlightRefresh({
        provider: "Google",
        read: () => t.query(api.googleOAuth.getOwnedConnection, { user_id: ana, installation_id: ids.google }),
        claim: async (installation_id, expected_enc, now) => {
          const first = meanwhile;
          meanwhile = undefined;
          await first?.();
          return await t.mutation(api.googleOAuth.claimRefresh, { installation_id, expected_enc, now });
        },
        write: (installation_id, outcome) => t.mutation(api.googleOAuth.writeRefreshOutcome, { installation_id, ...outcome }),
        decrypt: async (enc) => (await decryptRefreshToken(enc, APP_NEW)) ?? (await decryptRefreshToken(enc, OAUTH)),
        encrypt: (plain) => encryptRefreshToken(plain, APP_NEW),
        request: async (token) => {
          spent.push(token);
          return { ok: true, status: 200, tok: { access_token: `fresh-${spent.length}`, expires_in: 3600 } };
        },
        force,
        errors: { noConnection: "none", undecryptable: "undecryptable", reconnect: "reconnect" },
      });
      const res = await refresh(() => beforeClaim(() => refresh(), t));
      return { res, spent, stored: (await appTokens(t, APP_NEW)).slice(3, 5) };
    }
    const moveAll = async (_: unknown, t: any) => expect((await run(t, { dry: false })).counts.moved).toBe(6);
    const HOUR = 3_600_000;

    test.each([["an expired token", -HOUR, false], ["a token the provider just refused", HOUR, true]] as const)("%s is still refreshed, not handed out again", async (_, expires, force) => {
      const { res, spent, stored } = await refreshing(Date.now() + expires, force, moveAll);
      expect(res).toMatchObject({ ok: true, token: "fresh-1" });
      expect(res.expires_at).toBeGreaterThan(Date.now());
      expect(spent).toEqual(["google-refresh-ccc"]);
      expect(stored).toEqual(["google-refresh-ccc", "fresh-1"]);
    });

    test.each([["expired", -HOUR, false], ["refused", HOUR, true]] as const)("%s: a token another caller fetched meanwhile is used, and the grant is spent once", async (_, expires, force) => {
      const { res, spent } = await refreshing(Date.now() + expires, force, async (again, t) => {
        await moveAll(again, t);
        await again();
      });
      expect(res).toMatchObject({ ok: true, token: "fresh-1" });
      expect(spent).toHaveLength(1);
    });
  });

  test("works on a deployment that has no connection key", async () => {
    const { t } = await stockedAll();
    for (const n of ["secrets", "secret_versions", "secret_values", "mod_secrets", "issue_sync_sources"]) await t.run(async (ctx: any) => { for (const r of await ctx.db.query(n).collect()) await ctx.db.delete(r._id); });
    await t.run(async (ctx: any) => { for (const r of await ctx.db.query("app_installations").collect()) if (r.provider === "kaneo") await ctx.db.delete(r._id); });
    delete process.env[CUR];
    await expect(run(t)).rejects.toThrow(CUR);
    swap();
    expect((await run(t, { dry: false })).counts).toEqual({ total: 6, current: 0, moved: 6, unreadable: 0, dead: 0, changed: 0 });
  });

  test("with VAULT_KEY_SOURCE set, a token still under the previous secret is sealed rather than lost", async () => {
    const { t } = await stockedAll();
    swap();
    process.env.VAULT_KEY_SOURCE = "env";
    try {
      expect((await run(t, { dry: false })).counts).toMatchObject({ total: 23, moved: 23, dead: 0 });
      expect(await tokensOf(t)).toEqual(TOKENS);
    } finally {
      delete process.env.VAULT_KEY_SOURCE;
    }
  });
});

test("every column that holds a credential is moved by the pass or named here", () => {
  const found: string[] = [];
  for (const [table, def] of Object.entries((schema as any).tables)) {
    const walk = (validator: any, path: string) => {
      for (const [k, f] of Object.entries<any>(validator?.fields ?? {})) {
        if (/_enc$|^value_digest$|_access_token$|^bot_token$|^token$/.test(k)) found.push(`${path}.${k}`);
        else if (f.kind === "object") walk(f, `${path}.${k}`);
      }
    };
    walk((def as any).validator, table);
  }
  expect(found.sort()).toEqual([
    // Tokens codecast itself hands out, for its own doors: no other service takes them.
    "artifact_identities.token", "call_guest_links.token", "cli_auth_requests.token", "closed_pictures.token", "conversations.cloud_placement_progress.token", "live_activities.pending_end.token",
    "priority_pass_schedules.token", "repo_lease_grants.token", "repo_leases.token", "share_redemptions.token", "vault_upload_tickets.token",
    // connectionKeyRotation.itemsOf
    "app_installations.access_token_enc", "app_installations.endpoint_enc", "app_installations.refresh_token_enc",
    "app_installations.pending_replacement.access_token_enc", "app_installations.pending_replacement.refresh_token_enc",
    "google_installations.access_token_enc", "google_installations.refresh_token_enc",
    "issue_sync_sources.webhook_secret_enc", "mod_secrets.value_enc",
    "secret_values.value_enc", "secret_versions.value_digest", "secret_versions.value_enc", "secrets.value_digest", "secrets.value_enc",
    "slack_installations.bot_token", "slack_user_tokens.token", "github_installation_tokens.token", "users.github_access_token",
  ].sort());
});
