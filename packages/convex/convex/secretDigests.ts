// "Already saved as …" (docs/architecture/vault.md "Same value"): before a
// person saves a value, the Vault page asks whether its workspace already
// holds the same one under another name, by the keyed digest every value
// write stores (lib/secretDigest.ts). Values written before digests existed
// get one from `run`, a backfill that decrypts each once.
import { v } from "convex/values";
import { action, internalAction, internalMutation, internalQuery } from "./functions";
import { internal } from "./_generated/api";
import type { Id } from "./_generated/dataModel";
import { validatePayload, type SecretKind, type SecretPayload } from "@codecast/shared/contracts/secrets";
import { isRestricted } from "@codecast/shared/contracts/secretAccess";
import { requireTeamMembership, workspaceKey } from "./lib/access";
import { decryptSecret, otherDigestsOf, sealRowOf, secretDigestOf } from "./lib/secretCrypto";
import { loadCiphertexts } from "./secrets";
import { orKeyServiceError } from "./lib/keyService";
import { vaultRows } from "./lib/managedSecret";

const kindValidator = v.union(v.literal("key"), v.literal("login"), v.literal("signin"), v.literal("file"));

/** The ready secret in this workspace holding the value with one of `digests` (one per key a stored digest may be under), other than `except`: its name and short id. */
export const holderOf = internalQuery({
  args: { user_id: v.id("users"), digests: v.optional(v.array(v.string())), digest: v.optional(v.string()), previous_digest: v.optional(v.string()), team_id: v.optional(v.id("teams")), except: v.optional(v.string()) },
  handler: async (ctx, args): Promise<{ name: string; short_id: string } | null> => {
    if (args.team_id) await requireTeamMembership(ctx, args.user_id, args.team_id);
    const workspace = workspaceKey(args.team_id ? { type: "team", teamId: args.team_id } : { type: "personal", userId: args.user_id });
    const rows = await ctx.db.query("secrets").withIndex("by_workspace", (q) => q.eq("workspace", workspace)).collect();
    // Never names a guarded or restricted secret: confirming its value would answer for someone who cannot open it.
    const hit = vaultRows(rows).find((r) => r.status === "ready" && !r.ask_first && !r.touch_id && !isRestricted(r.access as any) && !!r.value_digest && [args.digest, args.previous_digest, ...(args.digests ?? [])].includes(r.value_digest) && String(r._id) !== args.except);
    return hit ? { name: hit.name, short_id: hit.short_id } : null;
  },
});

/** Refuses a caller outside the team, before anything is computed under its key. */
export const mayAsk = internalQuery({
  args: { user_id: v.id("users"), team_id: v.id("teams") },
  handler: async (ctx, args): Promise<void> => {
    await requireTeamMembership(ctx, args.user_id, args.team_id);
  },
});

/**
 * Whether the workspace a write would land in already holds this value under another name. Nothing is stored or recorded,
 * so it answers a person's own signed-in page only (no api token: an agent cannot probe values by guessing), and never
 * about a secret behind Ask first or Passkey, whose value only a gated reveal may confirm.
 */
export const sameValue = action({
  args: { kind: kindValidator, payload: v.any(), team_id: v.optional(v.id("teams")), personal: v.optional(v.boolean()), except: v.optional(v.string()) },
  handler: async (ctx, args): Promise<{ name: string; short_id: string } | null> => {
    const userId: Id<"users"> | null = await ctx.runQuery(internal.secrets.callerOf, {});
    if (!userId) return null;
    const checked = validatePayload(args.kind as SecretKind, args.payload);
    if ("error" in checked) return null;
    const workspace = workspaceKey(args.team_id && !args.personal ? { type: "team", teamId: args.team_id } : { type: "personal", userId });
    if (args.team_id && !args.personal) await ctx.runQuery(internal.secretDigests.mayAsk, { user_id: userId, team_id: args.team_id });
    // A hint beside the form: with the key service away it says nothing, and the save itself says why.
    const digest = await orKeyServiceError(() => secretDigestOf(ctx, args.kind as SecretKind, checked.payload, workspace));
    if (!digest || typeof digest === "object") return null;
    const digests = [digest, ...(await otherDigestsOf(args.kind as SecretKind, checked.payload, workspace))];
    return await ctx.runQuery(internal.secretDigests.holderOf, { user_id: userId, digests, team_id: args.personal ? undefined : args.team_id, except: args.except });
  },
});

const PAGE = 40;
const versionOf = (r: { value_updated_at?: number; updated_at: number }) => r.value_updated_at ?? r.updated_at;

export const page = internalQuery({
  args: { cursor: v.union(v.string(), v.null()) },
  handler: async (ctx, args) => {
    const got = await ctx.db.query("secrets").paginate({ cursor: args.cursor, numItems: PAGE });
    const rows = vaultRows(got.page)
      .filter((r) => r.status === "ready" && r.kind !== "signin" && !r.value_digest)
      .map((r) => ({ id: r._id, seal_row: sealRowOf(r), workspace: r.workspace, kind: r.kind, value_id: r.value_id, value_enc: r.value_enc, version: versionOf(r) }));
    return { rows, scanned: got.page.length, cursor: got.continueCursor, done: got.isDone };
  },
});

/** Sets a digest only on the value it was computed from: a write since then brings its own. */
export const setDigest = internalMutation({
  args: { id: v.id("secrets"), digest: v.string(), version: v.number() },
  handler: async (ctx, args) => {
    const row = await ctx.db.get(args.id);
    if (!row || row.value_digest || versionOf(row) !== args.version) return false;
    await ctx.db.patch(args.id, { value_digest: args.digest });
    return true;
  },
});

/**
 * Backfill: a digest for every stored value that has none. A dry run (the
 * default) only counts; `dry: false` writes; `auto: true` schedules the next
 * page. Idempotent: a row with a digest, or written since its page was read,
 * is left alone. `packages/convex/run.sh secretDigests:run '{"dry":false,"auto":true}'`.
 */
export const run = internalAction({
  args: { dry: v.optional(v.boolean()), auto: v.optional(v.boolean()), cursor: v.optional(v.string()) },
  handler: async (ctx, args): Promise<{ scanned: number; missing: number; set: number; undecryptable: number; done: boolean }> => {
    const dry = args.dry !== false;
    const got: { rows: { id: Id<"secrets">; seal_row: string; workspace: string; kind: SecretKind; value_id?: Id<"secret_values">; value_enc?: string; version: number }[]; scanned: number; cursor: string; done: boolean } =
      await ctx.runQuery(internal.secretDigests.page, { cursor: args.cursor ?? null });
    const ciphers = await loadCiphertexts(ctx, got.rows);
    let set = 0;
    let undecryptable = 0;
    for (const [i, r] of got.rows.entries()) {
      const payload = ciphers[i] ? ((await decryptSecret(ciphers[i]!, r.workspace, r.seal_row)) as SecretPayload | null) : null;
      if (!payload) {
        undecryptable++;
        continue;
      }
      const digest = await secretDigestOf(ctx, r.kind, payload, r.workspace);
      if (!digest || dry) continue;
      if (await ctx.runMutation(internal.secretDigests.setDigest, { id: r.id, digest, version: r.version })) set++;
    }
    if (args.auto && !got.done) await ctx.scheduler.runAfter(0, internal.secretDigests.run, { dry, auto: true, cursor: got.cursor });
    return { scanned: got.scanned, missing: got.rows.length, set, undecryptable, done: got.done };
  },
});
