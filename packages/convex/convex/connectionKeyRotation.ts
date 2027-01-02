// Moving everything this deployment stores encrypted to what a write would
// make now: from the previous deployment key to the current one, from an OAuth
// app's previous secret to its current one, or into the sealed format once
// VAULT_KEY_SOURCE is set (lib/sealed.ts), and counting what is not there yet.
// The order of steps is in docs/architecture/vault.md "Moving to the key
// service", "Replacing the key" and "Replacing an app's secret".
//
// Every place a credential is stored is listed in `itemsOf`: a new column that
// holds one is added there, or replacing a key loses it.
//
// Nothing here returns, logs or throws a value, a key or a ciphertext: only
// counts leave.
import { v } from "convex/values";
import { internalAction, internalMutation, internalQuery } from "./functions";
import { internal } from "./_generated/api";
import type { Id } from "./_generated/dataModel";
import type { SecretKind } from "@codecast/shared/contracts/secrets";
import { decryptRefreshToken, decryptUnder, encryptRefreshToken, GOOGLE_SECRET_ENV, googleEnv, REFRESH_TOKEN_HKDF_INFO } from "./googleOAuth";
import { KeyServiceError, newDataKey, unwrapDataKey } from "./lib/keyService";
import { previousSecret } from "./lib/previousSecret";
import { trySigning } from "./lib/signInTokens";
import { APP_KEY_ENV, tryAppKey } from "./lib/githubAppToken";
import { isSealed, keySource, openAsNow, openOr, sealOr, type KeyCtx, type Place } from "./lib/sealed";
import { connectionPlace, githubInstallationPlace, githubUserPlace, googlePlace, modSecretPlace, slackBotPlace, slackUserPlace, webhookSecretPlace } from "./lib/sealedPlaces";
import { decryptSecret, sealRowOf, secretDigestOf, secretHkdfInfo, secretPlace } from "./lib/secretCrypto";
import { MOD_SECRET_HKDF_INFO } from "./modSecrets";
import { isConnectorId, providerEnv, PROVIDERS } from "./oauthConnectors";
import { loadCiphertexts } from "./secrets";
import { connectionKey, connectionSecretsKey, decryptUnderConnectionKeys, isTokenConnectorId, previousConnectionKey, SIGNED_CONNECTION, TOKEN_CONNECTION_HKDF_INFO } from "./tokenConnectors";
import { WHISK_TOKEN_HKDF_INFO } from "./whisk";
import { whiskEnv, WHISK_PROVIDER, WHISK_SECRET_ENV } from "./lib/whisk";

// Holders before secret_values: an inline value moved out meanwhile is still met there.
const TABLES = [
  "secrets", "secret_versions", "secret_values", "mod_secrets", "app_installations", "google_installations", "issue_sync_sources",
  "slack_installations", "slack_user_tokens", "github_installation_tokens", "users",
] as const;
const FIELDS = [
  "value_enc", "value_digest", "access_token_enc", "refresh_token_enc", "endpoint_enc", "webhook_secret_enc",
  "pending_replacement.access_token_enc", "pending_replacement.refresh_token_enc", "bot_token", "token", "github_access_token",
] as const;
type Table = (typeof TABLES)[number];
type Field = (typeof FIELDS)[number];
const tableValidator = v.union(...TABLES.map((t) => v.literal(t)));
const fieldValidator = v.union(...FIELDS.map((f) => v.literal(f)));

/**
 * How a value was stored before the sealed format, and still is while
 * VAULT_KEY_SOURCE is unset: under the deployment's connection key, under an
 * OAuth app's own client secret, or as it is.
 */
type Before = { under: "connection"; info: string } | { under: "app"; app: string } | { under: "nothing" };

/** One stored credential, or one digest with where the value it was taken from is. */
type Item = { table: Table; id: string; field: Field; stored: string } & (
  | { place: Place; before: Before }
  | { kind: SecretKind | null; workspace: string; seal_row: string; value_id?: Id<"secret_values">; value_enc?: string }
);

const at = (row: any, field: Field) => field.split(".").reduce((o, k) => o?.[k], row);

/** Every credential in a row, and every digest of one. */
async function itemsOf(ctx: { db: any }, table: Table, row: any): Promise<Item[]> {
  const out: Item[] = [];
  const add = (field: Field, place: Place, before: Before) => {
    const stored = at(row, field);
    if (stored) out.push({ table, id: String(row._id), field, stored, place, before });
  };
  const connection = (info: string): Before => ({ under: "connection", info });
  const plain: Before = { under: "nothing" };
  switch (table) {
    case "secrets":
    case "secret_versions":
    case "secret_values": {
      const secret = table === "secrets" ? row : await ctx.db.get(row.secret_id);
      const seal_row = secret ? sealRowOf(secret) : String(row.secret_id);
      add("value_enc", secretPlace(row.workspace, seal_row), connection(secretHkdfInfo(row.workspace))); // inline in the first two: a row from before secret_values
      if (row.value_digest) {
        out.push({ table, id: String(row._id), field: "value_digest", stored: row.value_digest, kind: secret?.kind ?? null, workspace: row.workspace, seal_row, value_id: row.value_id, value_enc: row.value_enc });
      }
      break;
    }
    case "mod_secrets":
      add("value_enc", modSecretPlace(String(row.mod_id), row.name), connection(MOD_SECRET_HKDF_INFO));
      break;
    case "app_installations": {
      if (row.access_token_enc === SIGNED_CONNECTION && !row.endpoint_enc) break;
      const before: Before = isTokenConnectorId(row.provider) ? connection(TOKEN_CONNECTION_HKDF_INFO) : { under: "app", app: row.provider };
      for (const field of ["access_token_enc", "refresh_token_enc", "endpoint_enc"] as const) add(field, connectionPlace(row.provider, row, field), before);
      // A reconnect waiting for its confirmation is sealed for the row it will be promoted into.
      for (const field of ["access_token_enc", "refresh_token_enc"] as const) add(`pending_replacement.${field}`, connectionPlace(row.provider, row, field), before);
      break;
    }
    case "google_installations":
      for (const field of ["access_token_enc", "refresh_token_enc"] as const) add(field, googlePlace(row.scope_user_id, row.email, field), { under: "app", app: "google" });
      break;
    case "issue_sync_sources":
      add("webhook_secret_enc", webhookSecretPlace(String(row._id)), connection(TOKEN_CONNECTION_HKDF_INFO));
      break;
    case "slack_installations":
      add("bot_token", slackBotPlace(row.workspace_id), plain);
      break;
    case "slack_user_tokens":
      add("token", slackUserPlace(row.workspace_id, row.slack_user_id), plain);
      break;
    case "github_installation_tokens":
      add("token", githubInstallationPlace(row.installation_id, row.repository), plain);
      break;
    case "users":
      add("github_access_token", githubUserPlace(String(row.github_id ?? row._id)), plain);
      break;
  }
  return out;
}

/** An OAuth app's own secret, the setting it is in and its derivation, under which its tokens were encrypted; null when the app is not set up here. */
function appKey(app: string): { name: string; secret: string; info: string } | null {
  const [name, secret, info] =
    app === "google" ? [GOOGLE_SECRET_ENV, googleEnv()?.clientSecret, REFRESH_TOKEN_HKDF_INFO]
    : app === WHISK_PROVIDER ? [WHISK_SECRET_ENV, whiskEnv()?.secret, WHISK_TOKEN_HKDF_INFO]
    : isConnectorId(app) ? [PROVIDERS[app].env.clientSecret, providerEnv(PROVIDERS[app])?.clientSecret, REFRESH_TOKEN_HKDF_INFO]
    : ["", undefined, ""];
  return secret ? { name, secret, info } : null;
}

/** Whether an app's secret is being replaced: its previous one is set too. */
const replacingApp = (app: string): boolean => {
  const key = appKey(app);
  return !!key && previousSecret(key.name) !== null;
};
const APPS = ["google", WHISK_PROVIDER, ...Object.keys(PROVIDERS)];

async function openBefore(stored: string, before: Before): Promise<string | null> {
  if (before.under === "nothing") return stored;
  if (before.under === "connection") return await decryptUnderConnectionKeys(stored, before.info);
  const key = appKey(before.app);
  return key ? await decryptUnder(stored, key.name, key.info) : null;
}

async function writeBefore(plain: string, before: Before): Promise<string> {
  if (before.under === "nothing") return plain;
  if (before.under === "connection") return await encryptRefreshToken(plain, connectionKey("Replacing the connection secrets key"), before.info);
  const key = appKey(before.app);
  if (!key) throw new Error(`${before.app} is not set up on this deployment`);
  return await encryptRefreshToken(plain, key.secret, key.info);
}

/** Whether an item is already stored the way a write would store it now, and opens. */
async function isAsNow(item: Extract<Item, { place: Place }>): Promise<boolean> {
  if (keySource() !== "legacy") return (await openAsNow(item.stored, item.place)) !== null;
  if (isSealed(item.stored)) return false;
  const { before } = item;
  if (before.under === "nothing") return true;
  const key = before.under === "app" ? appKey(before.app) : { secret: connectionSecretsKey(), info: before.info };
  return !!key?.secret && (await decryptRefreshToken(item.stored, key.secret, key.info)) !== null;
}

// A stored value runs to about 700 KB, so a page stays far under a query's 16 MiB.
const PAGE = 8;

export const page = internalQuery({
  args: { table: tableValidator, cursor: v.union(v.string(), v.null()) },
  handler: async (ctx, args): Promise<{ items: Item[]; cursor: string; done: boolean }> => {
    const got = await (ctx.db.query(args.table) as any).paginate({ cursor: args.cursor, numItems: PAGE });
    const items = await Promise.all(got.page.map((row: any) => itemsOf(ctx, args.table, row)));
    return { items: items.flat(), cursor: got.continueCursor, done: got.isDone };
  },
});

/** One item as it is stored now, or null when it is gone. */
export const itemNow = internalQuery({
  args: { table: tableValidator, id: v.string(), field: fieldValidator },
  handler: async (ctx, args): Promise<Item | null> => {
    const id = ctx.db.normalizeId(args.table, args.id);
    const row = id ? await ctx.db.get(id) : null;
    return row ? ((await itemsOf(ctx, args.table, row)).find((i) => i.field === args.field) ?? null) : null;
  },
});

// A refresh spends the old token and then writes the new pair over the exact
// ciphertexts it read (lib/tokenRefresh): one changed under it would lose the
// new pair for good. Its lease is short, but an action holding a lapsed one may
// still finish, so a row is left alone for as long as an action can live.
const REFRESH_SETTLES_MS = 30 * 60_000;
const refreshing = (row: any, now: number) => !!row.refresh_lease_id && (row.refresh_lease_until ?? 0) + REFRESH_SETTLES_MS > now;

/** Replace a stored string only while it is still the one `next` was made from, so a write made meanwhile stands. */
export const replace = internalMutation({
  args: { table: tableValidator, id: v.string(), field: fieldValidator, expected: v.string(), next: v.string() },
  handler: async (ctx, args): Promise<boolean> => {
    const id = ctx.db.normalizeId(args.table, args.id);
    const row: any = id ? await ctx.db.get(id) : null;
    if (!row || at(row, args.field) !== args.expected || refreshing(row, Date.now())) return false;
    const [outer, inner] = args.field.split(".");
    await ctx.db.patch(row._id, { [outer]: inner ? { ...row[outer], [inner]: args.next } : args.next });
    return true;
  },
});

/**
 * What an item should become: "current" when it already is what a write makes
 * now, "unreadable" when no key opens it, "dead" when it is a sign-in whose
 * own app no longer opens it (someone has to connect it again, and no
 * deployment key would help).
 */
async function judge(ctx: NonNullable<KeyCtx>, item: Item): Promise<"current" | "unreadable" | "dead" | { next: string }> {
  if ("place" in item) {
    if (await isAsNow(item)) return "current";
    const { stored, place, before } = item;
    const plain = await openOr(stored, place, () => openBefore(stored, before));
    if (plain === null) return before.under === "app" && !isSealed(stored) ? "dead" : "unreadable";
    const next = await sealOr(ctx, plain, place, () => writeBefore(plain, before));
    return (await openOr(next, place, () => openBefore(next, before))) === plain ? { next } : "unreadable";
  }
  // A digest is taken again from the value it stands for.
  const [enc] = await loadCiphertexts(ctx, [item]);
  const payload = enc ? await decryptSecret(enc, item.workspace, item.seal_row) : null;
  if (!payload || !item.kind) return "unreadable";
  const next = await secretDigestOf(ctx, item.kind, payload, item.workspace);
  if (!next) return "unreadable";
  return next === item.stored ? "current" : { next };
}

/** While VAULT_KEY_SOURCE is unset, tokens under nothing are as a write leaves them, and so are those under an app's own secret unless that secret is being replaced. */
const concerns = (item: Item) =>
  keySource() !== "legacy" || !("place" in item) || item.before.under === "connection" || isSealed(item.stored) || (item.before.under === "app" && replacingApp(item.before.app));

const countsValidator = v.object({ total: v.number(), current: v.number(), moved: v.number(), unreadable: v.number(), dead: v.number(), changed: v.number() });
type Counts = { total: number; current: number; moved: number; unreadable: number; dead: number; changed: number };
const resumeValidator = v.object({ table: tableValidator, cursor: v.union(v.string(), v.null()), places: v.record(v.string(), countsValidator) });
type Resume = { table: Table; cursor: string | null; places: Record<string, Counts> };
type Walk = { target: ReturnType<typeof keySource>; previous_key_set: boolean; replacing_apps: string[]; done: boolean; counts: Counts; places: Record<string, Counts>; next?: Resume };

const NONE: Counts = { total: 0, current: 0, moved: 0, unreadable: 0, dead: 0, changed: 0 };
// Short of the 100 s a proxy in front of the backend may allow a call: a longer walk hands back `next`.
const BUDGET_MS = 60_000;
const ATTEMPTS = 3;

/** Every item once: counted, and with `write` moved to what a write would make now. */
async function walk(ctx: any, write: boolean, resume?: Resume): Promise<Walk> {
  const target = keySource();
  const replacing_apps = APPS.filter(replacingApp);
  // An app's secret can be replaced on a deployment that never had a connection key.
  const key = target === "kms" || (target === "legacy" && replacing_apps.length) ? connectionSecretsKey() : connectionKey("Replacing the connection secrets key");
  const started = Date.now();
  const places: Record<string, Counts> = { ...resume?.places };
  const finish = (next?: Resume): Walk => {
    const counts = { ...NONE };
    for (const c of Object.values(places)) for (const k of Object.keys(NONE) as (keyof Counts)[]) counts[k] += c[k];
    return { target, previous_key_set: !!key && previousConnectionKey() !== null, replacing_apps, done: !next, counts, places, ...(next ? { next } : {}) };
  };

  const judgeCtx = write ? ctx : { runQuery: ctx.runQuery, runMutation: null };
  const settle = async (first: Item): Promise<Exclude<keyof Counts, "total"> | null> => {
    let item = first;
    for (let attempt = 1; ; attempt++) {
      const verdict = await judge(judgeCtx, item);
      if (typeof verdict === "string") {
        if (verdict === "current" || verdict === "dead") return verdict;
      } else if (!write) return "moved";
      else if (await ctx.runMutation(internal.connectionKeyRotation.replace, { table: item.table, id: item.id, field: item.field, expected: item.stored, next: verdict.next })) return "moved";
      // Written since it was read, or its old value is gone: judge what is stored now.
      const now: Item | null = await ctx.runQuery(internal.connectionKeyRotation.itemNow, { table: item.table, id: item.id, field: item.field });
      if (!now) return null;
      if (verdict === "unreadable" && now.stored === item.stored) return "unreadable";
      if (attempt === ATTEMPTS) return "changed";
      item = now;
    }
  };

  let table: Table = resume?.table ?? TABLES[0];
  let cursor = resume?.cursor ?? null;
  for (;;) {
    const got: { items: Item[]; cursor: string; done: boolean } = await ctx.runQuery(internal.connectionKeyRotation.page, { table, cursor });
    for (const item of got.items) {
      if (!concerns(item)) continue;
      const outcome = await settle(item);
      if (!outcome) continue;
      const place = `${item.table}.${item.field}`;
      const c = places[place] ?? NONE;
      places[place] = { ...c, total: c.total + 1, [outcome]: c[outcome] + 1 };
    }
    cursor = got.cursor;
    if (got.done) {
      const after = TABLES[TABLES.indexOf(table) + 1];
      if (!after) return finish();
      table = after;
      cursor = null;
    }
    if (Date.now() - started > BUDGET_MS) return finish({ table, cursor, places });
  }
}

/**
 * Move everything that is not yet what a write would make now. A dry run (the
 * default) does all of it but the writes, so its `moved` is what `dry: false`
 * will move. A value is written only once it was opened, sealed again and read
 * back the same, and only over the ciphertext it came from. Counts: `current`
 * were already there, `unreadable` open under no key and are left as they
 * are, `dead` are sign-ins their own app's secrets no longer open, `changed`
 * kept being written meanwhile or are being refreshed (run it again in half an
 * hour). A second run moves nothing. A key service that does not answer stops the run
 * with its error; what was moved stays moved. When `done` is false, call it
 * again with `resume` set to the `next` it returned: counts carry on.
 * `replacing_apps` names the apps whose previous secret is set; while
 * VAULT_KEY_SOURCE is unset, only their sign-ins are counted and moved.
 * `packages/convex/run.sh connectionKeyRotation:run '{"dry":false}'`.
 */
export const run = internalAction({
  args: { dry: v.optional(v.boolean()), resume: v.optional(resumeValidator) },
  handler: async (ctx, args): Promise<Walk & { dry: boolean }> => {
    const dry = args.dry !== false;
    return { dry, ...(await walk(ctx, !dry, args.resume)) };
  },
});

/**
 * Whether anything stored still needs an older key. Writes nothing.
 * `needs_older` counts what still does. `safe_to_remove` is true when
 * everything opens as a write would store it now: under the key service then,
 * CONNECTION_SECRETS_KEY and its previous one can go; under the deployment's
 * own key, the previous one can (which has to be set, or nothing was
 * learned about it). An `unreadable` item keeps it false: it was either lost
 * before the move began (the count taken then says so) or a key is set to the
 * wrong value. It does not speak for an app's previous secret: that one can go
 * when its app is in `replacing_apps`, `needs_older` is 0 and `dead` is what
 * it was before the replacement. Resumes like `run`.
 */
export const check = internalAction({
  args: { resume: v.optional(resumeValidator) },
  handler: async (ctx, args): Promise<Omit<Walk, "counts"> & { needs_older: number; unreadable: number; safe_to_remove: boolean }> => {
    const { counts, ...rest } = await walk(ctx, false, args.resume);
    return { ...rest, needs_older: counts.moved, unreadable: counts.unreadable, safe_to_remove: rest.done && (rest.target === "kms" || rest.previous_key_set) && counts.current + counts.dead === counts.total };
  },
});

/**
 * Whether the key service works from here with the settings as they are, asked
 * before VAULT_KEY_SOURCE, SIGN_IN_KEY_SOURCE and GITHUB_APP_KEY_SOURCE are switched to it: it makes a
 * data key, opens it again, and must refuse to open it under another
 * workspace's name; then it signs a sign-in token that ended long ago and
 * checks it against the published key. Both are thrown away. With a key for the
 * GitHub App set, GitHub is asked whether it is this App's. `checked` names what was tried.
 */
export const keyServiceCheck = internalAction({
  args: {},
  handler: async (): Promise<{ ok: boolean; reason?: string; checked?: string[] }> => {
    try {
      const { plain, ...key } = await newDataKey("check", "value");
      const again = await unwrapDataKey(key, "check", "value");
      if (!again || again.join() !== plain.join()) return { ok: false, reason: "a new data key did not open again" };
      if (await unwrapDataKey(key, "another-check", "value")) return { ok: false, reason: "a data key opened under another workspace's name" };
      await trySigning();
      if (!process.env[APP_KEY_ENV]?.trim()) return { ok: true, checked: ["vault", "sign-in"] };
      const reason = await tryAppKey();
      return reason ? { ok: false, reason } : { ok: true, checked: ["vault", "sign-in", "github-app"] };
    } catch (error) {
      if (error instanceof KeyServiceError) return { ok: false, reason: `${error.code}: ${error.message}` };
      throw error;
    }
  },
});
