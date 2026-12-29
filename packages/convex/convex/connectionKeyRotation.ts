// Moving everything stored under the deployment's connection key
// (CONNECTION_SECRETS_KEY) from the previous key to the current one, and
// counting what still needs the previous one. The order of steps is in
// docs/architecture/vault.md "Replacing the key".
//
// Every place that key reaches is listed in `itemsOf`: a new column encrypted
// or hashed under it is added there, or replacing the key loses it. OAuth
// tokens (Google, Linear, Notion, Whisk) derive from each app's own client
// secret and are not here.
//
// Nothing here returns, logs or throws a value, a key or a ciphertext: only
// counts leave.
import { v } from "convex/values";
import { internalAction, internalMutation, internalQuery } from "./functions";
import { internal } from "./_generated/api";
import type { Id } from "./_generated/dataModel";
import type { SecretKind, SecretPayload } from "@codecast/shared/contracts/secrets";
import { decryptRefreshToken, encryptRefreshToken } from "./googleOAuth";
import { secretHkdfInfo } from "./lib/secretCrypto";
import { valueDigest } from "./lib/secretDigest";
import { MOD_SECRET_HKDF_INFO } from "./modSecrets";
import { loadCiphertexts } from "./secrets";
import { connectionKey, decryptUnderConnectionKeys, isTokenConnectorId, previousConnectionKey, SIGNED_CONNECTION, TOKEN_CONNECTION_HKDF_INFO } from "./tokenConnectors";

// Holders before secret_values: an inline value moved out meanwhile is still met there.
const TABLES = ["secrets", "secret_versions", "secret_values", "mod_secrets", "app_installations", "issue_sync_sources"] as const;
const FIELDS = ["value_enc", "value_digest", "access_token_enc", "endpoint_enc", "webhook_secret_enc"] as const;
type Table = (typeof TABLES)[number];
type Field = (typeof FIELDS)[number];
const tableValidator = v.union(...TABLES.map((t) => v.literal(t)));
const fieldValidator = v.union(...FIELDS.map((f) => v.literal(f)));

/** One stored ciphertext, or one digest with where the value it was taken from is. */
type Item = { table: Table; id: string; field: Field; stored: string } & (
  | { info: string }
  | { kind: SecretKind | null; workspace: string; value_id?: Id<"secret_values">; value_enc?: string }
);

/** Everything in a row that depends on the connection key. */
async function itemsOf(ctx: { db: any }, table: Table, row: any): Promise<Item[]> {
  const out: Item[] = [];
  const cipher = (field: Field, info: string) => {
    if (row[field]) out.push({ table, id: String(row._id), field, stored: row[field], info });
  };
  switch (table) {
    case "secrets":
    case "secret_versions": {
      cipher("value_enc", secretHkdfInfo(row.workspace)); // the legacy inline value
      if (row.value_digest) {
        const kind = table === "secrets" ? row.kind : ((await ctx.db.get(row.secret_id))?.kind ?? null);
        out.push({ table, id: String(row._id), field: "value_digest", stored: row.value_digest, kind, workspace: row.workspace, value_id: row.value_id, value_enc: row.value_enc });
      }
      break;
    }
    case "secret_values":
      cipher("value_enc", secretHkdfInfo(row.workspace));
      break;
    case "mod_secrets":
      cipher("value_enc", MOD_SECRET_HKDF_INFO);
      break;
    case "app_installations":
      if (!isTokenConnectorId(row.provider)) break; // OAuth: under its app's client secret
      if (row.access_token_enc !== SIGNED_CONNECTION) cipher("access_token_enc", TOKEN_CONNECTION_HKDF_INFO);
      cipher("endpoint_enc", TOKEN_CONNECTION_HKDF_INFO);
      break;
    case "issue_sync_sources":
      cipher("webhook_secret_enc", TOKEN_CONNECTION_HKDF_INFO);
      break;
  }
  return out;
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

/** Replace a stored string only while it is still the one `next` was made from, so a write made meanwhile stands. */
export const replace = internalMutation({
  args: { table: tableValidator, id: v.string(), field: fieldValidator, expected: v.string(), next: v.string() },
  handler: async (ctx, args): Promise<boolean> => {
    const id = ctx.db.normalizeId(args.table, args.id);
    const row: any = id ? await ctx.db.get(id) : null;
    if (!row || row[args.field] !== args.expected) return false;
    await ctx.db.patch(row._id, { [args.field]: args.next });
    return true;
  },
});

/** What an item should become: "current" when it already is under the current key, "unreadable" when neither key opens it. */
async function judge(ctx: any, item: Item, key: string): Promise<"current" | "unreadable" | { next: string }> {
  if ("info" in item) {
    if ((await decryptRefreshToken(item.stored, key, item.info)) !== null) return "current";
    const plain = await decryptUnderConnectionKeys(item.stored, key, item.info);
    if (plain === null) return "unreadable";
    const next = await encryptRefreshToken(plain, key, item.info);
    return (await decryptRefreshToken(next, key, item.info)) === plain ? { next } : "unreadable";
  }
  // A digest is taken again from the value it stands for.
  const [enc] = await loadCiphertexts(ctx, [item]);
  const json = enc ? await decryptUnderConnectionKeys(enc, key, secretHkdfInfo(item.workspace)) : null;
  if (json === null || !item.kind) return "unreadable";
  let payload: SecretPayload;
  try {
    payload = JSON.parse(json);
  } catch {
    return "unreadable"; // the parser's own message quotes the value
  }
  const next = await valueDigest(item.kind, payload, key);
  if (!next) return "unreadable";
  return next === item.stored ? "current" : { next };
}

const countsValidator = v.object({ total: v.number(), current: v.number(), moved: v.number(), unreadable: v.number(), changed: v.number() });
type Counts = { total: number; current: number; moved: number; unreadable: number; changed: number };
const resumeValidator = v.object({ table: tableValidator, cursor: v.union(v.string(), v.null()), places: v.record(v.string(), countsValidator) });
type Resume = { table: Table; cursor: string | null; places: Record<string, Counts> };
type Walk = { previous_key_set: boolean; done: boolean; counts: Counts; places: Record<string, Counts>; next?: Resume };

const NONE: Counts = { total: 0, current: 0, moved: 0, unreadable: 0, changed: 0 };
// Short of the 100 s a proxy in front of the backend may allow a call: a longer walk hands back `next`.
const BUDGET_MS = 60_000;
const ATTEMPTS = 3;

/** Every item once: counted, and with `write` moved to the current key. */
async function walk(ctx: any, write: boolean, resume?: Resume): Promise<Walk> {
  const key = connectionKey("Replacing the connection secrets key");
  const started = Date.now();
  const places: Record<string, Counts> = { ...resume?.places };
  const finish = (next?: Resume): Walk => {
    const counts = { ...NONE };
    for (const c of Object.values(places)) for (const k of Object.keys(NONE) as (keyof Counts)[]) counts[k] += c[k];
    return { previous_key_set: previousConnectionKey(key) !== null, done: !next, counts, places, ...(next ? { next } : {}) };
  };

  const settle = async (first: Item): Promise<Exclude<keyof Counts, "total"> | null> => {
    let item = first;
    for (let attempt = 1; ; attempt++) {
      const verdict = await judge(ctx, item, key);
      if (typeof verdict === "string") {
        if (verdict === "current") return verdict;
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
 * Re-encrypt everything still under the previous key. A dry run (the default)
 * does all of it but the writes, so its `moved` is what `dry: false` will
 * move. A value is written only once it was decrypted, encrypted again and
 * read back the same, and only over the ciphertext it came from. Counts:
 * `current` were already under the current key, `unreadable` open under
 * neither key and are left as they are, `changed` kept being written
 * meanwhile (run it again). A second run moves nothing. When `done` is false,
 * call it again with `resume` set to the `next` it returned: counts carry on.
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
 * Whether anything stored still needs the previous key. Writes nothing.
 * `safe_to_remove` is true only when every place was read with the previous
 * key set and everything opens under the current one. An `unreadable` item
 * keeps it false: it was either lost before the replacement began (the count
 * taken then says so) or the previous key is set to the wrong value. Resumes
 * like `run`.
 */
export const check = internalAction({
  args: { resume: v.optional(resumeValidator) },
  handler: async (ctx, args): Promise<{ previous_key_set: boolean; done: boolean; needs_previous: number; unreadable: number; safe_to_remove: boolean; places: Record<string, Counts>; next?: Resume }> => {
    const { counts, ...rest } = await walk(ctx, false, args.resume);
    return { ...rest, needs_previous: counts.moved, unreadable: counts.unreadable, safe_to_remove: rest.done && rest.previous_key_set && counts.current === counts.total };
  },
});
