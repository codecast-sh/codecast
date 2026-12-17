// Vault (docs/architecture/vault.md): the team's keys, logins, files and
// saved browser sign-ins, readable by every member and their agents, or by
// one person when personal.
//
// One handler set serves the web (session auth) and the CLI (api_token) the
// way agentDefinitions does. Rows are workspace scoped: reads are one equality
// per held key (heldKeysFor), and a write names its workspace (a team or
// personal), never a guess. The payload is encrypted under the deployment's
// connection key with the workspace in the HKDF info, so a ciphertext bound to
// one workspace fails to decrypt anywhere else, and it is kept in
// secret_values, apart from the row, so a metadata read never loads it. No
// query returns it: values
// leave through `reveal` (a signed-in person) and `cliRead` (an agent's
// token, naming its session), each recording an event before the value goes
// out, and through `redactionValues`, which feeds the caller's own daemon its
// redaction list. An Ask first secret holds an agent's read until a person
// approves it for that session (a decision on the conversation). Rotate keeps
// the previous value for 7 days (`versions`, `restore`). Every refusal is a
// sentence that says what to do next.

import { v } from "convex/values";
import { action, internalMutation, internalQuery, mutation, query } from "./functions";
import { getAuthUserId } from "@convex-dev/auth/server";
import { internal } from "./_generated/api";
import type { Doc, Id } from "./_generated/dataModel";
import { enqueuePendingMessage, getAuthenticatedUserId } from "./pendingMessages";
import { canAccessConversation, heldKeysFor, requireTeamMembership, workspaceKey } from "./lib/access";
import { decryptRefreshToken, encryptRefreshToken } from "./googleOAuth";
import { connectionKey } from "./tokenConnectors";
import { nextShortId } from "./counters";
import { withdrawCore } from "./sessionDecisions";
import { approvalHolds } from "./lib/secretAskFirst";
import { readGate } from "./lib/secretReadGate";
import { fileAccessAsk } from "./lib/secretAccessAsks";
import { bumpRedaction, recordSecretEvent, redactionCounter, refreshApprovalDecision } from "./lib/secretApprovals";
import { renewalOf } from "./lib/secretRenewal";
import { notifyAsked } from "./lib/secretAskNotice";
import { valueDigest } from "./lib/secretDigest";
import { consumePresence } from "./lib/presence";
import { displayName } from "./lib/displayNames";
import { findConversationByAnyRefWhere } from "./conversationSessionLookup";
import { isConversationOwner } from "./privacy";
import { pickOnlineLocalDevice } from "./cloud";
import { isConvexId } from "@codecast/shared/entities";
import {
  bareSite,
  chromeSigninRunSite,
  cleanSecretEdit,
  cleanSecretList,
  cleanSecretSites,
  compareSecrets,
  loginSitesProblem,
  siteProblem,
  ambiguousSecretName,
  envFor,
  envNameProblem,
  payloadFingerprint,
  pickSecretByName,
  redactionValuesOf,
  REDACTION_RULES_VERSION,
  secretEnvProblem,
  secretNameProblem,
  signinExpiresAt,
  signinScopeProblem,
  validatePayload,
  SECRET_VERSION_TTL_MS,
  type LoginPayload,
  type SecretKind,
  type SecretMeta,
  type SecretNeedsApproval,
  type SecretPayload,
  type SecretVersionMeta,
  type SigninPayload,
} from "@codecast/shared/contracts/secrets";
import { DAEMON_COMMAND_TTL_MS, formatVaultDeclined, formatVaultReady, isHostedAgentType } from "@codecast/shared/contracts";
import { isManaged, vaultRows } from "./lib/managedSecret";
import { accessForWrite, accessInputValidator, accessRefusal, accessSummary, accessInputOf, fillNeed, heldForPerson, roleFor, vaultAccessFor, type AccessInput, type VaultJudge } from "./lib/secretAccess";
import { atLeast, isExposed, isRestricted, type AccessSummary, type VaultRole } from "@codecast/shared/contracts/secretAccess";

type SecretRow = Doc<"secrets">;

const kindValidator = v.union(v.literal("key"), v.literal("login"), v.literal("signin"), v.literal("file"));
const purposeValidator = v.union(v.literal("get"), v.literal("run"), v.literal("env"), v.literal("otp"), v.literal("signin"));

/** Where a write lands: a team (membership checked) or the caller's personal workspace. Exactly one. */
const workspaceArgs = { team_id: v.optional(v.id("teams")), personal: v.optional(v.boolean()) };

const HKDF_PREFIX = "codecast-secret-v1:";
const MAX_NOTE = 2000;
const MAX_LIST = 32;
const EVENTS_SHOWN = 50;

const deploymentKey = () => connectionKey("Vault");
export const secretDigestOf = (kind: SecretKind, payload: SecretPayload) => valueDigest(kind, payload, deploymentKey());

export async function encryptSecret(payload: SecretPayload, workspace: string): Promise<string> {
  return encryptRefreshToken(JSON.stringify(payload), deploymentKey(), HKDF_PREFIX + workspace);
}

/** The payload, or null when the ciphertext does not belong to this workspace (or the key changed). */
export async function decryptSecret(enc: string, workspace: string): Promise<SecretPayload | null> {
  const json = await decryptRefreshToken(enc, deploymentKey(), HKDF_PREFIX + workspace);
  return json === null ? null : JSON.parse(json);
}

const undecryptable = (row: { name: string }) =>
  `${row.name} no longer decrypts in its workspace (it was moved, or the deployment key changed): store its value again with cast vault rotate ${row.name}`;

// ── Access ───────────────────────────────────────────────────────────────────

async function requireCaller(ctx: any, apiToken?: string): Promise<Id<"users">> {
  const userId = await getAuthenticatedUserId(ctx, apiToken);
  if (!userId) throw new Error("Unauthorized: sign in, or run `cast auth` on this machine");
  return userId;
}

/** For actions, which have no db: the web session or the token's user. */
export const callerOf = internalQuery({
  args: { api_token: v.optional(v.string()) },
  handler: async (ctx, args) => await getAuthenticatedUserId(ctx, args.api_token),
});

async function resolveWriteKey(
  ctx: any,
  userId: Id<"users">,
  args: { team_id?: Id<"teams">; personal?: boolean },
): Promise<{ workspace: string; team_id?: Id<"teams"> } | { error: string }> {
  if (args.team_id && args.personal) return { error: "Choose one place for the secret: a team or personal, not both" };
  if (args.team_id) {
    await requireTeamMembership(ctx, userId, args.team_id);
    return { workspace: workspaceKey({ type: "team", teamId: args.team_id }), team_id: args.team_id };
  }
  if (args.personal) return { workspace: workspaceKey({ type: "personal", userId }) };
  return { error: "Say where the secret goes: --team <team> for the team, or --personal for you alone" };
}

async function byName(ctx: any, workspace: string, name: string): Promise<SecretRow | null> {
  return await ctx.db.query("secrets").withIndex("by_workspace_name", (q: any) => q.eq("workspace", workspace).eq("name", name)).filter((q: any) => q.eq(q.field("managed_by"), undefined)).first();
}

/** All rows across the workspaces the viewer holds a key for. */
async function rowsFor(ctx: any, userId: Id<"users">): Promise<SecretRow[]> {
  const rows: SecretRow[] = [];
  for (const key of await heldKeysFor(ctx, userId)) {
    rows.push(...vaultRows<SecretRow>(await ctx.db.query("secrets").withIndex("by_workspace", (q: any) => q.eq("workspace", key)).collect()));
  }
  return rows;
}

/**
 * A secret by short id (`sec-4`), Convex id or name, inside the viewer's
 * workspaces. A ref shaped like an id that finds nothing is tried as a name
 * (a name stored before secretNameProblem refused that shape). A name the
 * viewer holds in more than one workspace resolves by pickSecretByName:
 * `prefer` (the repo profile's workspace) or `status` settles it, else it is
 * refused with the short ids that tell the rows apart, for a read and a write
 * alike, so a team repo never reads or rewrites a person's own secret of the
 * same name.
 */
export async function findSecret(
  ctx: any,
  userId: Id<"users">,
  ref: string,
  need: VaultRole | "see",
  opts: { prefer?: string; status?: SecretRow["status"]; judge?: VaultJudge } = {},
): Promise<SecretRow | { error: string }> {
  const r = ref.trim();
  const keys = await heldKeysFor(ctx, userId);
  let row: SecretRow | null = null;
  if (/^sec-\d+$/i.test(r)) row = await ctx.db.query("secrets").withIndex("by_short_id", (q: any) => q.eq("short_id", r.toLowerCase())).first();
  else if (isConvexId(r)) {
    const id = ctx.db.normalizeId("secrets", r);
    row = id ? await ctx.db.get(id) : null;
  }
  if (isManaged(row)) row = null;
  if (!row || !keys.has(row.workspace)) {
    const found: SecretRow[] = [];
    for (const key of keys) {
      const hit = await byName(ctx, key, r);
      if (hit) found.push(hit);
    }
    const picked = pickSecretByName(found, r, opts);
    if (picked && "ambiguous" in picked) return { error: ambiguousSecretName(r, picked.ambiguous) };
    row = picked;
  }
  if (!row) return { error: `No secret ${r} that you can read: cast vault lists them, and cast vault request ${r} asks a person for it` };
  if (need === "see") return row;
  const role = (opts.judge ?? (await vaultAccessFor(ctx, userId))).roleOf(row);
  return atLeast(role, need) ? row : { error: await accessRefusal(ctx, row, role, need) };
}

/**
 * The session a request or a read names, when the caller owns it; else none.
 * A teammate's shared session is viewable, never the caller's to act from:
 * naming it would wake it with a "human" line, notify its people and put the
 * read on its record.
 */
async function resolveConversation(ctx: any, userId: Id<"users">, ref?: string): Promise<Doc<"conversations"> | null> {
  if (!ref) return null;
  return (await findConversationByAnyRefWhere(ctx, ref, (c: any) => isConversationOwner(ctx, userId, c))) as any;
}

// ── Who answers for a sign-in's sites ────────────────────────────────────────

/**
 * A browser writes back every cookie it holds for a sign-in's sites, so the
 * sites are a person's decision: a token that could set them for the team
 * would plant a jar for a site and collect the real session of the next
 * teammate who signs in there. undefined when a person set them (signed in to
 * the app, or through a Save sign-in from my Chrome they asked a laptop for),
 * else the user whose token did; such a sign-in signs in and takes write-backs
 * only from that user's browsers until a person sets its sites.
 */
async function scopedBy(ctx: any, userId: Id<"users">, person: boolean, sites: string[] | undefined): Promise<Id<"users"> | undefined> {
  if (person || !sites?.length || (await captureAskedFor(ctx, userId, sites))) return undefined;
  return userId;
}

/**
 * The person's own save from their Chrome still running for these sites: the
 * cookies their laptop stores with their token are theirs. Either Save sign-in
 * on the Vault page (requestSigninCapture's vault_capture_signin, pending until
 * the daemon reports it), or Run on an agent's `save-signin --from-chrome` card
 * (lib/commandRuns.ts: pressed by the person, signed in; its run_cast is acked
 * at start, so the decision's run state is what says it is still going).
 */
/**
 * The pending vault_capture_signin of this person's that `ref` names, for these
 * sites and not yet spent: what lets a laptop's token write a restricted
 * sign-in's value for the person who asked on the web. One write spends it.
 */
async function vouchFor(ctx: any, userId: Id<"users">, ref: string, row: SecretRow): Promise<Id<"daemon_commands"> | null> {
  const id = ctx.db.normalizeId("daemon_commands", ref);
  const c: Doc<"daemon_commands"> | null = id ? await ctx.db.get(id) : null;
  if (!c || String(c.user_id) !== String(userId) || c.command !== "vault_capture_signin" || !c.person_asked) return null;
  if (c.vouch_spent_at || c.executed_at || c.error || Date.now() - c.created_at > DAEMON_COMMAND_TTL_MS || !row.sites?.length) return null;
  return captureIsFor(c, row) ? c._id : null;
}

/**
 * The person's pressed Run of an agent's `cast vault save-signin <site> --from-chrome` card, still going, for
 * this row (its site, its `--name`, its `--team`/`--personal`) and not yet used: the write that run makes is the
 * person's, once, like a Save sign-in they pressed on the web (vouchFor).
 */
async function runVouchFor(ctx: any, userId: Id<"users">, row: SecretRow): Promise<Id<"session_decisions"> | null> {
  if (!row.sites?.length) return null;
  const now = Date.now();
  const pressed: Doc<"session_decisions">[] = await ctx.db
    .query("session_decisions")
    .withIndex("by_user_status_resolved", (q: any) => q.eq("user_id", userId).eq("status", "answered").gte("resolved_at", now - DAEMON_COMMAND_TTL_MS))
    .collect();
  for (const d of pressed) {
    if (d.vouch_spent_at || (d.run?.state !== "queued" && d.run?.state !== "running")) continue;
    const argv = d.run.argv;
    const site = chromeSigninRunSite(argv);
    const flag = (f: string) => { const i = argv.indexOf(f); return i >= 0 ? argv[i + 1] : undefined; };
    const workspace = flag("--team") ? `team:${flag("--team")}` : argv.includes("--personal") ? `user:${String(userId)}` : null;
    if (!site || workspace !== row.workspace || flag("--name") !== row.name) continue;
    if (row.sites.every((s) => bareSite(s) === bareSite(site))) return d._id;
  }
  return null;
}

/** Whether a capture command names this row: its site, its workspace, and its name when it gives one. */
function captureIsFor(c: Doc<"daemon_commands">, row: { name?: string; workspace: string; sites?: string[] }): boolean {
  try {
    const a = JSON.parse(c.args ?? "{}");
    const workspace = a.team_id ? `team:${a.team_id}` : a.personal ? `user:${String(c.user_id)}` : null;
    if (typeof a.site !== "string" || workspace !== row.workspace) return false;
    if (a.name && row.name !== undefined && a.name !== row.name) return false;
    return !!row.sites?.length && row.sites.every((s) => bareSite(s) === bareSite(a.site));
  } catch {
    return false;
  }
}

/**
 * The "Who can use it" a person picked for a Save sign-in on the web, from
 * their pending vault_capture_signin for these sites: the server applies it to
 * the sign-in their laptop creates, so a daemon that predates access (and
 * never forwards it) lands the sign-in restricted all the same.
 */
async function captureAccessFor(ctx: any, userId: Id<"users">, row: { name: string; workspace: string; sites?: string[] }): Promise<AccessInput | null> {
  if (!row.sites?.length) return null;
  const now = Date.now();
  const pending: Doc<"daemon_commands">[] = await ctx.db
    .query("daemon_commands")
    .withIndex("by_user_pending", (q: any) => q.eq("user_id", userId).eq("executed_at", undefined))
    .collect();
  for (const c of pending.reverse()) {
    if (c.command !== "vault_capture_signin" || !c.person_asked || now - c.created_at > DAEMON_COMMAND_TTL_MS || !captureIsFor(c, row)) continue;
    try {
      const a = JSON.parse(c.args ?? "{}");
      if (a.access) return a.access as AccessInput;
    } catch {
      continue;
    }
  }
  return null;
}

async function captureAskedFor(ctx: any, userId: Id<"users">, sites: string[]): Promise<boolean> {
  const now = Date.now();
  const forSites = (site: unknown) => typeof site === "string" && sites.every((s) => bareSite(s) === bareSite(site));
  const pending: Doc<"daemon_commands">[] = await ctx.db
    .query("daemon_commands")
    .withIndex("by_user_pending", (q: any) => q.eq("user_id", userId).eq("executed_at", undefined))
    .collect();
  const fromVaultPage = pending.some((c) => {
    if (c.command !== "vault_capture_signin" || now - c.created_at > DAEMON_COMMAND_TTL_MS) return false;
    try {
      return forSites(JSON.parse(c.args ?? "{}").site);
    } catch {
      return false;
    }
  });
  if (fromVaultPage) return true;
  const pressed: Doc<"session_decisions">[] = await ctx.db
    .query("session_decisions")
    .withIndex("by_user_status_resolved", (q: any) => q.eq("user_id", userId).eq("status", "answered").gte("resolved_at", now - DAEMON_COMMAND_TTL_MS))
    .collect();
  return pressed.some((d) => (d.run?.state === "queued" || d.run?.state === "running") && forSites(chromeSigninRunSite(d.run.argv)));
}

/** Signed in to the app, not an api token: an agent holds the token, so guarded changes (lib/secretAccess heldForPerson) take a person. */
const isPerson = async (ctx: any) => !!(await getAuthUserId(ctx));

const foreignScope = (row: { name: string; sites_by_token?: Id<"users"> }, userId: Id<"users">) =>
  row.sites_by_token && String(row.sites_by_token) !== String(userId)
    ? `${row.name}'s site was set by a teammate's agent, not a person, so only their browsers use it: a person confirms its sites in its panel on the Vault page, or saves the sign-in again from their own Chrome`
    : null;

// ── Values (secret_values) ───────────────────────────────────────────────────

/** Where a value's ciphertext is: its secret_values row, or inline on a row written before the split (LEGACY, moveValuesOut). */
type ValueRef = { value_id?: Id<"secret_values">; value_enc?: string };

const hasValue = (h: ValueRef) => !!(h.value_id || h.value_enc);

/** What an action carries to load a value later: the id, or the legacy inline ciphertext when there is none. */
const valueRefOf = (h: ValueRef): ValueRef => (h.value_id ? { value_id: h.value_id } : { value_enc: h.value_enc });

/** A holder's value as a secret_values row, moving a legacy inline ciphertext there first. */
async function valueIdOf(ctx: any, secret: { _id: Id<"secrets">; workspace: string }, h: ValueRef): Promise<Id<"secret_values"> | undefined> {
  if (h.value_id) return h.value_id;
  if (!h.value_enc) return undefined;
  return await ctx.db.insert("secret_values", { secret_id: secret._id, workspace: secret.workspace, value_enc: h.value_enc });
}

export const ciphertexts = internalQuery({
  args: { ids: v.array(v.id("secret_values")) },
  handler: async (ctx, args) => await Promise.all(args.ids.map(async (id) => (await ctx.db.get(id))?.value_enc ?? null)),
});

// A value runs to SECRET_PAYLOAD_MAX before encryption, so a handful per query
// keeps each read far under Convex's 16 MiB cap.
const CIPHER_BATCH = 8;
// Batches read this many at a time. A workspace with a few hundred secrets
// holds thousands of value refs; one query after another took redactionValues
// to 30 s under load, past the daemon's timeout, so every daemon refetched it
// each minute and held two action slots for the whole wait (2026-12-14).
const CIPHER_READS_IN_FLIGHT = 8;

/** The ciphertexts refs point at, in order (null for one that is gone), read a batch per query. */
export async function loadCiphertexts(ctx: any, refs: ValueRef[]): Promise<(string | null)[]> {
  const out = refs.map((r) => (r.value_id ? null : r.value_enc ?? null));
  const ids = refs.flatMap((r, i) => (r.value_id ? [[i, r.value_id] as const] : []));
  const chunks: (typeof ids)[] = [];
  for (let i = 0; i < ids.length; i += CIPHER_BATCH) chunks.push(ids.slice(i, i + CIPHER_BATCH));
  let next = 0;
  const reader = async () => {
    while (next < chunks.length) {
      const chunk = chunks[next++];
      const got: (string | null)[] = await ctx.runQuery(internal.secrets.ciphertexts, { ids: chunk.map(([, id]) => id) });
      chunk.forEach(([at], k) => { out[at] = got[k]; });
    }
  };
  await Promise.all(Array.from({ length: Math.min(CIPHER_READS_IN_FLIGHT, chunks.length) }, reader));
  return out;
}

// ── Ask first approvals ──────────────────────────────────────────────────────

/**
 * Drop a secret's approvals. After a new value, the approved ones: a person
 * approved the value they knew. When Ask first is switched or the secret
 * goes, every one, and a decision still open is withdrawn with `reason`, so
 * the queue keeps nothing that can no longer do anything.
 */
async function clearApprovals(ctx: any, row: SecretRow, which: "approved" | "all", reason = "") {
  const now = Date.now();
  for (const a of await ctx.db.query("secret_approvals").withIndex("by_secret_conversation", (q: any) => q.eq("secret_id", row._id)).collect()) {
    if (which === "approved" && a.status !== "approved") continue;
    // Deleted before the withdraw, so its settle finds no approval to mark denied.
    await ctx.db.delete(a._id);
    if (a.status !== "pending") continue;
    // A batched decision still covering other secrets stays open for them, rewritten to name only those.
    if (await refreshApprovalDecision(ctx, a.decision_id)) continue;
    const decision = await ctx.db.get(a.decision_id);
    if (decision?.status === "pending") await withdrawCore(ctx, decision, now, undefined, reason);
  }
}

// ── Bookkeeping ──────────────────────────────────────────────────────────────

/** The version of a row's value a write-back names; a row stored before value_updated_at existed falls back to updated_at. */
const valueVersion = (row: SecretRow) => row.value_updated_at ?? row.updated_at;

/**
 * The version a new value gets: past the millisecond it is written in and past
 * the one it replaces. An event stamped in that millisecond (a feed sync just
 * before the rotate) belongs to the value it replaced, so reachedUser never
 * counts it as the new value reaching anyone.
 */
const nextValueVersion = (row: SecretRow, now: number) => Math.max(now + 1, valueVersion(row) + 1);

/**
 * The fields a metadata write patches: who and when, for display. A row from
 * before value_updated_at gets it pinned first, so the edit does not look like
 * a new value to a machine about to write a sign-in back.
 */
const metaStamp = (row: SecretRow, by: Id<"users">) => ({ updated_by: by, updated_at: Date.now(), value_updated_at: valueVersion(row) });

async function redactionVersionFor(ctx: any, userId: Id<"users">): Promise<string> {
  // The rules that turn a payload into values are part of the version: a daemon holding values the old rules produced refetches.
  const parts: string[] = [`rules=${REDACTION_RULES_VERSION}`];
  for (const key of [...(await heldKeysFor(ctx, userId))].sort()) {
    const row = await ctx.db.query("counters").withIndex("by_name", (q: any) => q.eq("name", redactionCounter(key))).unique();
    parts.push(`${key}=${row?.value ?? 0}`);
  }
  return parts.join(",");
}

/** With `kind`, the vars the secret would inject (named, or derived from its name) are checked too (secretEnvProblem). */
function metaProblem(fields: { name?: string; kind?: SecretKind; env?: string[]; note?: string; sites?: string[] }): string | null {
  if (fields.name !== undefined) {
    const p = secretNameProblem(fields.name);
    if (p) return p;
  }
  for (const e of fields.env ?? []) {
    const p = envNameProblem(e);
    if (p) return p;
  }
  if (fields.name !== undefined && fields.kind) {
    const p = secretEnvProblem({ name: fields.name, kind: fields.kind, env: fields.env });
    if (p) return p;
  }
  if ((fields.note?.length ?? 0) > MAX_NOTE) return `A note holds at most ${MAX_NOTE} characters: keep the details in a doc and link it`;
  for (const site of fields.sites ?? []) {
    const p = siteProblem(site);
    if (p) return p;
  }
  return null;
}


/** What a row stores about its value, computed when the value is written: nothing here is ever read by decrypting. */
function valueFields(kind: SecretKind, payload: SecretPayload) {
  return {
    fingerprint: payloadFingerprint(kind, payload),
    signin_expires_at: kind === "signin" ? signinExpiresAt(payload as SigninPayload) : undefined,
    has_otp: kind === "login" ? !!(payload as LoginPayload).totp_seed : undefined,
  };
}

const valueFieldValidators = {
  fingerprint: v.optional(v.string()),
  value_digest: v.optional(v.string()),
  signin_expires_at: v.optional(v.number()),
  has_otp: v.optional(v.boolean()),
};

async function namesOf(ctx: any, ids: (Id<"users"> | undefined)[]): Promise<Map<string, string>> {
  const out = new Map<string, string>();
  for (const id of new Set(ids.filter(Boolean).map(String))) out.set(id, displayName(await ctx.db.get(id as Id<"users">)));
  return out;
}

/** What one viewer may see of a row beyond its metadata: their role, who has access, the asks they may answer. */
type RowView = { role: VaultRole; access?: AccessSummary; asks?: SecretMeta["access_asks"] };

const nameFrom = (ctx: any, names: Map<string, string>) => async (id: Id<"users">) => names.get(String(id)) ?? displayName(await ctx.db.get(id));

async function viewOf(ctx: any, row: SecretRow, judge: VaultJudge, names: Map<string, string>): Promise<RowView> {
  const role = judge.roleOf(row);
  if (!isRestricted(row.access as any)) return { role };
  const access = await accessSummary(ctx, row, nameFrom(ctx, names));
  // An ask is its asker's and its answerers': the managers and the admins.
  const answers = role === "manage" || judge.isAdminOf(row);
  const open = (await ctx.db.query("secret_access_asks").withIndex("by_secret_user", (q: any) => q.eq("secret_id", row._id)).collect())
    .filter((a: Doc<"secret_access_asks">) => !a.declined_at && (answers || String(a.user_id) === String(judge.userId)));
  const asks = await Promise.all(open.map(async (a: Doc<"secret_access_asks">) => ({
    by: String(a.user_id), by_name: await nameFrom(ctx, names)(a.user_id), why: a.why, at: a.at, mine: String(a.user_id) === String(judge.userId),
    decision_id: a.decision_id ? String(a.decision_id) : undefined,
    // The asking session, by short id, so an answerer can open it before giving it the secret.
    session: a.conversation_id ? ((await ctx.db.get(a.conversation_id)) as Doc<"conversations"> | null)?.short_id ?? undefined : undefined,
  })));
  return { role, access, ...(asks.length ? { asks } : {}) };
}

/**
 * A row as every surface sees it: metadata only. Built field by field so a new
 * column never leaks by default. A viewer without use gets the locked
 * projection: what it is called and who has access, nothing about the value,
 * its use, its guards or why it was asked for.
 */
function metaOf(row: SecretRow, names: Map<string, string>, view: RowView = { role: "manage" }): SecretMeta {
  // A request holds no value, and whoever fills it needs to see what it is for: never locked.
  if (view.role === "none" && row.status === "ready") {
    return {
      _id: String(row._id),
      short_id: row.short_id,
      name: row.name,
      kind: row.kind,
      status: "locked",
      workspace: row.workspace,
      team_id: row.team_id ? String(row.team_id) : undefined,
      created_at: row.created_at,
      updated_at: row.created_at,
      role: "none",
      locked: true,
      access: view.access,
      access_asks: view.asks,
    };
  }
  return {
    _id: String(row._id),
    short_id: row.short_id,
    name: row.name,
    kind: row.kind,
    status: row.status,
    workspace: row.workspace,
    team_id: row.team_id ? String(row.team_id) : undefined,
    env: row.env,
    sites: row.sites,
    note: row.note,
    fingerprint: row.fingerprint,
    signin_expires_at: row.signin_expires_at,
    created_by: String(row.created_by),
    created_by_name: names.get(String(row.created_by)),
    created_at: row.created_at,
    updated_at: row.updated_at,
    value_updated_at: valueVersion(row),
    rotated_at: row.rotated_at,
    last_used_at: row.last_used_at,
    last_used_by_conversation: row.last_used_by_conversation ? String(row.last_used_by_conversation) : undefined,
    use_count: row.use_count,
    requested_by: row.requested_by ? String(row.requested_by) : undefined,
    requested_by_name: row.requested_by ? names.get(String(row.requested_by)) : undefined,
    requested_from_conversation: row.requested_from_conversation ? String(row.requested_from_conversation) : undefined,
    request_why: row.request_why,
    renewal: row.renewal ? { why: row.renewal.why, at: row.renewal.at, by_name: names.get(String(row.renewal.by)) } : undefined,
    updated_by_name: row.updated_by ? names.get(String(row.updated_by)) : undefined,
    has_otp: row.has_otp,
    ask_first: row.ask_first,
    touch_id: row.touch_id,
    version_count: row.version_count,
    role: view.role,
    access: view.access,
    exposed: isExposed(row as any) || undefined,
    access_asks: view.asks,
  };
}

const peopleOf = (r: SecretRow) => [r.created_by, r.requested_by, r.updated_by, r.renewal?.by];

// ── Reads (metadata) ─────────────────────────────────────────────────────────

/** Every secret the caller can read, open requests first. */
export const list = query({
  args: { api_token: v.optional(v.string()) },
  handler: async (ctx, args): Promise<SecretMeta[]> => {
    const userId = await requireCaller(ctx, args.api_token);
    const judge = await vaultAccessFor(ctx, userId);
    const rows = (await rowsFor(ctx, userId)).sort(compareSecrets);
    const views = await Promise.all(rows.map(async (r) => [r, judge.roleOf(r)] as const));
    // Names only of the rows the viewer may open, and of the people who asked for access.
    const names = await namesOf(ctx, views.flatMap(([r, role]) => (role === "none" && r.status === "ready" ? [] : peopleOf(r))));
    return await Promise.all(rows.map(async (r) => metaOf(r, names, await viewOf(ctx, r, judge, names))));
  },
});

/** One secret's metadata (`cast vault show`). `status` settles a name in several workspaces the way a fill does (`cast vault fill` asks for the request). */
export const show = query({
  args: { api_token: v.optional(v.string()), ref: v.string(), status: v.optional(v.union(v.literal("ready"), v.literal("requested"))) },
  handler: async (ctx, args): Promise<SecretMeta | { error: string }> => {
    const userId = await requireCaller(ctx, args.api_token);
    const judge = await vaultAccessFor(ctx, userId);
    const row = await findSecret(ctx, userId, args.ref, "see", { status: args.status, judge });
    if ("error" in row) return row;
    const names = await namesOf(ctx, peopleOf(row));
    return metaOf(row, names, await viewOf(ctx, row, judge, names));
  },
});

/**
 * The secret's recent activity, newest first, with who and from which
 * session. A deleted secret's trail is still found by its short id, inside
 * the workspaces the viewer holds.
 */
export const events = query({
  args: { api_token: v.optional(v.string()), ref: v.string() },
  handler: async (ctx, args) => {
    const userId = await requireCaller(ctx, args.api_token);
    const judge = await vaultAccessFor(ctx, userId);
    const row = await findSecret(ctx, userId, args.ref, "see", { judge });
    let evs: Doc<"secret_events">[];
    if (!("error" in row)) {
      // The trail names who used it from which session: its users' and its admins' to read.
      const role = judge.roleOf(row);
      if (!atLeast(role, "use") && !judge.isAdminOf(row)) return { error: await accessRefusal(ctx, row, role, "use") };
      evs = await ctx.db.query("secret_events").withIndex("by_secret_at", (q: any) => q.eq("secret_id", row._id)).order("desc").take(EVENTS_SHOWN);
    } else {
      const shortId = args.ref.trim().toLowerCase();
      if (!/^sec-\d+$/.test(shortId)) return row;
      const keys = await heldKeysFor(ctx, userId);
      evs = (await ctx.db.query("secret_events").withIndex("by_short_id_at", (q: any) => q.eq("secret_short_id", shortId)).order("desc").take(EVENTS_SHOWN))
        .filter((e) => keys.has(e.workspace));
      if (!evs.length) return row;
      // A secret deleted while restricted leaves its trail to its team's admins.
      if (evs.some((e) => e.kind === "deleted" && e.restricted) && !judge.isAdminOf(evs[0])) return row;
    }
    const names = await namesOf(ctx, evs.map((e) => e.actor_user_id));
    const decisions = new Map<string, string | undefined>();
    for (const id of new Set(evs.map((e) => e.decision_id).filter(Boolean).map(String))) {
      decisions.set(id, ((await ctx.db.get(id as Id<"session_decisions">)) as any)?.short_id);
    }
    const convs = new Map<string, any>();
    for (const id of new Set(evs.map((e) => e.conversation_id).filter(Boolean).map(String))) {
      const c: any = await ctx.db.get(id as Id<"conversations">);
      // A session the viewer cannot open is named as a session, never by its title.
      if (c) convs.set(id, (await canAccessConversation(ctx, userId, c)) ? { short_id: c.short_id, title: c.title } : { short_id: c.short_id });
    }
    return evs.map((e) => ({
      _id: String(e._id),
      kind: e.kind,
      at: e.at,
      purpose: e.purpose,
      detail: e.detail,
      actor_name: e.actor_user_id ? names.get(String(e.actor_user_id)) : undefined,
      conversation_id: e.conversation_id ? String(e.conversation_id) : undefined,
      session_short_id: e.conversation_id ? convs.get(String(e.conversation_id))?.short_id : undefined,
      session_title: e.conversation_id ? convs.get(String(e.conversation_id))?.title : undefined,
      decision_short_id: e.decision_id ? decisions.get(String(e.decision_id)) : undefined,
    }));
  },
});

/** Cheap poll for daemons: changes whenever any value the caller can read is written or deleted, or their workspaces change. */
export const redactionVersion = query({
  args: { api_token: v.string() },
  handler: async (ctx, args) => ({ version: await redactionVersionFor(ctx, await requireCaller(ctx, args.api_token)) }),
});

// ── Writes ───────────────────────────────────────────────────────────────────

export const resolveCreate = internalQuery({
  args: { user_id: v.id("users"), name: v.string(), ...workspaceArgs },
  handler: async (ctx, args) => {
    const where = await resolveWriteKey(ctx, args.user_id, args);
    if ("error" in where) return where;
    const twin = await byName(ctx, where.workspace, args.name);
    if (twin) return { error: duplicate(twin) };
    return where;
  },
});

const duplicate = (twin: SecretRow) =>
  twin.status === "requested"
    ? `${twin.name} is already requested (${twin.short_id}): fill it with cast vault fulfill ${twin.name}, or on the Vault page`
    : `${twin.name} already exists here (${twin.short_id}): replace its value with cast vault rotate ${twin.name}`;

export const insertSecret = internalMutation({
  args: {
    user_id: v.id("users"),
    workspace: v.string(),
    team_id: v.optional(v.id("teams")),
    name: v.string(),
    kind: kindValidator,
    value_enc: v.string(),
    ...valueFieldValidators,
    env: v.optional(v.array(v.string())),
    sites: v.optional(v.array(v.string())),
    note: v.optional(v.string()),
    person: v.boolean(),
    access: v.optional(accessInputValidator),
  },
  handler: async (ctx, args) => {
    // Checked again inside the transaction: two creates of one name race past resolveCreate.
    const twin = await byName(ctx, args.workspace, args.name);
    if (twin) return { error: duplicate(twin) };
    const now = Date.now();
    const { user_id, value_enc, person, access: given, ...fields } = args;
    const accessIn = given ?? (args.kind === "signin" && !person && args.team_id ? await captureAccessFor(ctx, user_id, { name: args.name, workspace: args.workspace, sites: args.sites }) : null);
    // Who may use it is set where the value first lands; the author keeps manage.
    const set = accessIn ? await accessForWrite(ctx, args.workspace, accessIn, user_id, now, user_id) : null;
    if (set && "error" in set) return set;
    if (set) (fields as any).access = set.access;
    const sites_by_token = args.kind === "signin" ? await scopedBy(ctx, user_id, person, args.sites) : undefined;
    const short_id = await nextShortId(ctx.db as any, "sec");
    const id = await ctx.db.insert("secrets", { ...fields, sites_by_token, short_id, status: "ready", created_by: user_id, created_at: now, updated_by: user_id, updated_at: now, value_updated_at: now } as any);
    await ctx.db.patch(id, { value_id: await valueIdOf(ctx, { _id: id, workspace: args.workspace }, { value_enc }) });
    await recordSecretEvent(ctx, { _id: id, workspace: args.workspace, name: args.name, short_id }, "created", { actor: user_id });
    await bumpRedaction(ctx, args.workspace);
    return { id: String(id), short_id, name: args.name, value_updated_at: now };
  },
});

/** Store a new secret. The workspace is explicit: a team the caller is in, or personal. */
export const create = action({
  args: {
    api_token: v.optional(v.string()),
    name: v.string(),
    kind: kindValidator,
    payload: v.any(),
    env: v.optional(v.array(v.string())),
    sites: v.optional(v.array(v.string())),
    note: v.optional(v.string()),
    access: v.optional(accessInputValidator),
    ...workspaceArgs,
  },
  handler: async (ctx, args): Promise<{ id: string; short_id: string; name: string; value_updated_at: number } | { error: string }> => {
    const userId = await ctx.runQuery(internal.secrets.callerOf, { api_token: args.api_token });
    if (!userId) return { error: "Unauthorized: sign in, or run `cast auth` on this machine" };
    const name = args.name.trim();
    const env = cleanSecretList(args.env);
    const sites = cleanSecretSites(args.sites);
    const note = args.note?.trim() || undefined;
    const problem = metaProblem({ name, kind: args.kind, env, sites, note }) ?? loginSitesProblem(args.kind, sites);
    if (problem) return { error: problem };
    const checked = validatePayload(args.kind as SecretKind, args.payload);
    if ("error" in checked) return checked;
    if (args.kind === "signin") {
      const outside = signinScopeProblem(checked.payload as SigninPayload, sites);
      if (outside) return { error: outside };
    }
    const where = await ctx.runQuery(internal.secrets.resolveCreate, { user_id: userId, name, team_id: args.team_id, personal: args.personal });
    if ("error" in where) return where;
    return await ctx.runMutation(internal.secrets.insertSecret, {
      user_id: userId,
      workspace: where.workspace,
      team_id: where.team_id,
      name,
      kind: args.kind,
      value_enc: await encryptSecret(checked.payload, where.workspace),
      ...valueFields(args.kind, checked.payload),
      value_digest: await secretDigestOf(args.kind, checked.payload),
      env,
      sites,
      note,
      person: await isPerson(ctx),
      access: args.access,
    });
  },
});

const alreadyFilled = (row: SecretRow) => `${row.name} already has a value: replace it with cast vault rotate ${row.name}`;

/** The row an action is about to write a value into, checked for access. */
export const valueTarget = internalQuery({
  args: { user_id: v.id("users"), ref: v.string(), want: v.union(v.literal("ready"), v.literal("requested")), need: v.union(v.literal("use"), v.literal("manage")), vouch: v.optional(v.string()) },
  handler: async (ctx, args) => {
    // A fill means the request: of one name in two workspaces, the requested row.
    const judge = await vaultAccessFor(ctx, args.user_id);
    const row = await findSecret(ctx, args.user_id, args.ref, "see", { judge, ...(args.want === "requested" ? { status: "requested" as const } : {}) });
    if ("error" in row) return row;
    // An open request holds no value, so anyone in the team fills it (lib/secretAccess fillNeed); everything else needs `need`.
    const role = judge.roleOf(row);
    const need = fillNeed(row, args.need);
    if (need && !atLeast(role, need)) return { error: await accessRefusal(ctx, row, role, need) };
    const renew = args.want === "requested" && row.status === "ready" && !!row.renewal;
    if (row.status !== args.want && !renew) {
      return { error: args.want === "ready" ? `${row.name} has no value yet (${row.short_id} is a request): fill it with cast vault fulfill ${row.name}` : alreadyFilled(row) };
    }
    // A sign-in saved again from the person's own Chrome, at their ask on the web, is the person's write: the
    // laptop names the vault_capture_signin it runs, still pending, for this site, and not yet used (vouchFor).
    const vouched = row.kind === "signin" ? (args.vouch ? await vouchFor(ctx, args.user_id, args.vouch, row) : null) ?? (await runVouchFor(ctx, args.user_id, row)) : null;
    return { renew, vouched: vouched ? String(vouched) : undefined, id: row._id, workspace: row.workspace, kind: row.kind, name: row.name, sites: row.sites, value_updated_at: valueVersion(row), ...valueRefOf(row) };
  },
});

export const storeValue = internalMutation({
  args: {
    user_id: v.id("users"),
    id: v.id("secrets"),
    workspace: v.string(),
    value_enc: v.string(),
    ...valueFieldValidators,
    event: v.union(v.literal("rotated"), v.literal("fulfilled"), v.literal("refreshed")),
    need: v.union(v.literal("use"), v.literal("manage")),
    person: v.boolean(),
    // A fill's choice of who may use it, replacing the request's proposal; the filler keeps manage.
    access: v.optional(accessInputValidator),
    // A person's capture this write runs for (valueTarget vouchFor): it counts as the person for a restricted
    // sign-in's guard, never for Ask first's, and is spent here.
    vouch: v.optional(v.union(v.id("daemon_commands"), v.id("session_decisions"))),
    // refresh: the value_updated_at this machine read the row at; a value written since refuses the write-back.
    // A login rotate passes the version it merged from, so a write in between is merged again rather than lost.
    expected_updated_at: v.optional(v.number()),
  },
  handler: async (ctx, args) => {
    const row = await ctx.db.get(args.id);
    // The ciphertext is bound to the workspace it was encrypted for; a row
    // that moved or vanished meanwhile must not take it.
    if (!row || row.workspace !== args.workspace) return { error: "The secret changed while saving: try again" };
    if (!(await heldKeysFor(ctx, args.user_id)).has(row.workspace)) return { error: `You can no longer write ${row.name}: ask someone in its team` };
    // Judged again on the row as it is now: its access may have changed since the action read it.
    const role = (await vaultAccessFor(ctx, args.user_id)).roleOf(row);
    const need = fillNeed(row, args.need);
    if (need && !atLeast(role, need)) return { error: await accessRefusal(ctx, row, role, need) };
    if (args.event === "refreshed") {
      const foreign = foreignScope(row, args.user_id);
      if (foreign) return { error: foreign };
      // A write-back follows an approved read: without one, a token's cookies would replace the session a person approved.
      if (row.ask_first && !args.person && !(await approvedForUser(ctx, row, args.user_id, Date.now()))) {
        return { error: `${row.name} is Ask first: a browser writes its cookies back only while one of your sessions holds an approval to read it` };
      }
    }
    const vouched = !!args.vouch && !row.ask_first && !(await ctx.db.get(args.vouch))?.vouch_spent_at;
    const held = args.event === "rotated" ? heldForPerson(row, args.person || vouched, "replaces its value") : null;
    if (held) return { error: held };
    if (vouched) await ctx.db.patch(args.vouch!, { vouch_spent_at: Date.now() });
    // A refresh names the value it read; naming none is as stale as naming an old one, so a blind overwrite never lands.
    if ((args.event === "refreshed" || args.expected_updated_at !== undefined) && valueVersion(row) !== args.expected_updated_at) {
      return {
        stale: true as const,
        value_updated_at: valueVersion(row),
        message: `${row.name} changed since this machine read it (a person or another browser wrote it): read it again before writing cookies back`,
      };
    }
    // A fill is the request's: a second fill that read the row while it was
    // still a request lands after the first, and would replace its value and
    // record a second fill.
    if (args.event === "fulfilled" && row.status !== "requested") return { error: alreadyFilled(row) };
    const now = Date.now();
    const version = nextValueVersion(row, now);
    const wasRequest = row.status === "requested";
    // A fill lands the value under the filler's access, or the request's proposal; either way the filler keeps manage and the asker keeps use.
    let access = row.access;
    if (args.event === "fulfilled" && wasRequest && row.workspace.startsWith("team:") && (args.access || isRestricted(row.access as any))) {
      const set = await accessForWrite(ctx, row.workspace, args.access ?? accessInputOf(row.access!), args.user_id, now, args.user_id, row.requested_by);
      if ("error" in set) return set;
      access = set.access;
    }
    // Exposure belongs to the value: only a different one clears it; a cookie refresh never does.
    const clearsExposure = args.event !== "refreshed" && (!args.value_digest || args.value_digest !== row.value_digest);
    // A sign-in's cookie refresh replaces in place; every other value write
    // keeps the one it replaces, and ends the approvals given for it.
    let value_id = row.value_id;
    if (args.event === "refreshed" && value_id) await ctx.db.patch(value_id, { value_enc: args.value_enc });
    else {
      if (args.event !== "refreshed" && hasValue(row)) {
        await keepVersion(ctx, row, args.user_id, now);
        await clearApprovals(ctx, row, "approved");
      }
      value_id = await valueIdOf(ctx, row, { value_enc: args.value_enc });
    }
    await ctx.db.patch(row._id, {
      value_id,
      value_enc: undefined,
      status: "ready",
      fingerprint: args.fingerprint,
      value_digest: args.value_digest,
      signin_expires_at: args.signin_expires_at,
      has_otp: args.has_otp,
      updated_by: args.user_id,
      updated_at: now,
      value_updated_at: version,
      access,
      ...(clearsExposure ? { exposed_at: undefined } : {}),
      ...(args.event === "rotated" ? { rotated_at: now, renewal: undefined } : {}),
      // New cookies under the row's sites: whoever wrote them answers for them, as at create.
      ...(row.kind === "signin" && args.event !== "refreshed" ? { sites_by_token: await scopedBy(ctx, args.user_id, args.person, row.sites) } : {}),
    });
    await recordSecretEvent(ctx, row, args.event, { actor: args.user_id });
    await bumpRedaction(ctx, row.workspace);
    const delivered = wasRequest && args.event === "fulfilled" ? await deliverReady(ctx, { ...row, status: "ready" }, args.user_id, !!args.has_otp)
      : args.event === "rotated" && row.renewal ? await deliverReady(ctx, row, args.user_id, !!args.has_otp, row.renewal.from) : false;
    return { id: String(row._id), short_id: row.short_id, name: row.name, delivered, value_updated_at: version };
  },
});

/** The row's current value as a version, restorable for SECRET_VERSION_TTL_MS. */
async function keepVersion(ctx: any, row: SecretRow, by: Id<"users">, now: number) {
  await ctx.db.insert("secret_versions", {
    secret_id: row._id,
    workspace: row.workspace,
    value_id: await valueIdOf(ctx, row, row),
    fingerprint: row.fingerprint,
    signin_expires_at: row.signin_expires_at,
    has_otp: row.has_otp,
    ...(row.exposed_at ? { exposed_at: row.exposed_at } : {}),
    ...(row.value_digest ? { value_digest: row.value_digest } : {}),
    rotated_at: now,
    rotated_by: by,
    expires_at: now + SECRET_VERSION_TTL_MS,
  });
  await ctx.db.patch(row._id, { version_count: (row.version_count ?? 0) + 1 });
}

/** Every session that asked for a requested secret, the first asker first. */
const askersOf = (row: SecretRow): Id<"conversations">[] =>
  [...new Set([row.requested_from_conversation, ...(row.also_requested_from ?? [])].filter((c): c is Id<"conversations"> => !!c))];

// A line from a person into every session that asked, waking each like a
// decision answer does. A hosted conversation takes input from its owner alone.
async function tellAskers(ctx: any, askers: Id<"conversations">[], from: Id<"users">, content: string, clientId: string): Promise<boolean> {
  let delivered = false;
  for (const id of askers) {
    const conversation: any = await ctx.db.get(id);
    if (!conversation) continue;
    if (isHostedAgentType(conversation.agent_type) && String(from) !== String(conversation.user_id)) continue;
    // The line is the Vault's own fixed notice, so it records nobody's input into the session.
    await enqueuePendingMessage(ctx, conversation, from, { content, client_id: clientId, human: true, wake_cause: "approval", server_notice: true });
    delivered = true;
  }
  return delivered;
}

/** The ready line to every asking session whose runner may use it; an asker it was restricted away from hears how to ask, never its env or sites. */
async function deliverReady(ctx: any, row: SecretRow, fulfiller: Id<"users">, hasOtp: boolean, askers = askersOf(row)): Promise<boolean> {
  const may: Id<"conversations">[] = [];
  const locked: Id<"conversations">[] = [];
  for (const id of askers) {
    const conversation: any = await ctx.db.get(id);
    if (!conversation) continue;
    (atLeast(await roleFor(ctx, conversation.user_id, row), "use") ? may : locked).push(id);
  }
  const told = await tellAskers(ctx, may, fulfiller, formatVaultReady({ short_id: row.short_id, name: row.name, kind: row.kind, vars: envFor(row).map((b) => b.var), sites: row.sites, has_otp: hasOtp }), `vault-ready:${String(row._id)}`);
  const refused = locked.length ? await tellAskers(ctx, locked, fulfiller, await accessRefusal(ctx, row, "none", "use"), `vault-ready-locked:${String(row._id)}`) : false;
  return told || refused;
}

const LOGIN_FIELDS = ["username", "password", "totp_seed", "url"] as const;

/** A login rotate changes only the fields it names: an absent field keeps its stored value, an empty one clears it. */
function mergeLogin(stored: LoginPayload, raw: unknown): unknown {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return raw;
  const next: Record<string, unknown> = { ...(raw as Record<string, unknown>) };
  for (const k of LOGIN_FIELDS) if (next[k] === undefined && stored[k] !== undefined) next[k] = stored[k];
  return next;
}

/** How many times a login rotate merges again after another write landed between its read and its write. */
const MERGE_ATTEMPTS = 3;

async function writeValue(
  ctx: any,
  args: { api_token?: string; ref: string; payload: unknown; expected_updated_at?: number; access?: AccessInput; vouch?: string },
  want: "ready" | "requested",
  event: "rotated" | "fulfilled" | "refreshed",
) {
  const userId = await ctx.runQuery(internal.secrets.callerOf, { api_token: args.api_token });
  if (!userId) return { error: "Unauthorized: sign in, or run `cast auth` on this machine" };
  for (let attempt = 1; ; attempt++) {
    // A sign-in's cookie write-back is upkeep by someone who uses it; every other value is a manager's.
    const need = event === "refreshed" ? "use" : "manage";
    const target = await ctx.runQuery(internal.secrets.valueTarget, { user_id: userId, ref: args.ref, want, need, vouch: args.vouch });
    if ("error" in target) return target;
    // Filling a renewal replaces the value in use, so it is a rotate: the old value stays restorable.
    if (target.renew) event = "rotated";
    // A refresh keeps no version, so it is only ever a sign-in's cookie upkeep; a new value for anything else is a rotate.
    if (event === "refreshed" && target.kind !== "signin") {
      return { error: `${target.name} is a ${target.kind}, and refresh only writes a saved sign-in's cookies back: replace its value with cast vault rotate ${target.name}, which keeps the old one for 7 days` };
    }
    let raw = args.payload;
    // A merged login is written only over the value it merged from.
    let expected = args.expected_updated_at;
    if (event === "rotated" && target.kind === "login" && hasValue(target)) {
      // One that no longer decrypts is replaced whole: rotate is how it gets fixed.
      const [enc] = await loadCiphertexts(ctx, [target]);
      const stored = enc ? await decryptSecret(enc, target.workspace) : null;
      if (stored) {
        raw = mergeLogin(stored as LoginPayload, raw);
        expected = target.value_updated_at;
      }
    }
    const checked = validatePayload(target.kind as SecretKind, raw);
    if ("error" in checked) return checked;
    if (target.kind === "signin") {
      const outside = signinScopeProblem(checked.payload as SigninPayload, target.sites);
      if (outside) return { error: outside };
    }
    const res = await ctx.runMutation(internal.secrets.storeValue, {
      user_id: userId,
      id: target.id,
      workspace: target.workspace,
      value_enc: await encryptSecret(checked.payload, target.workspace),
      ...valueFields(target.kind, checked.payload),
      value_digest: await secretDigestOf(target.kind as SecretKind, checked.payload),
      event,
      need,
      person: await isPerson(ctx),
      vouch: target.vouched,
      expected_updated_at: expected,
      access: args.access,
    });
    if (!res.stale || event !== "rotated") return res;
    if (attempt === MERGE_ATTEMPTS) return { error: `${target.name} kept changing while saving: try again` };
  }
}

const valueArgs = { api_token: v.optional(v.string()), ref: v.string(), payload: v.any(), vouch: v.optional(v.string()) };

/** Replace a secret's value; the previous one stays restorable for 7 days. A login keeps the fields the new payload leaves out. */
export const rotate = action({
  args: valueArgs,
  handler: async (ctx, args): Promise<any> => writeValue(ctx, args, "ready", "rotated"),
});

/**
 * A browser wrote a used sign-in's newer cookies back, so the saved session
 * stays alive. `expected_updated_at` is the row's value_updated_at when this
 * machine read it (cliRead returns it); a value written since, or no
 * expected_updated_at at all, answers `{ stale: true, value_updated_at,
 * message }` and stores nothing. A metadata edit (a note, Ask first) moves
 * updated_at only, so it never makes a write-back stale. No version is kept,
 * so only a ready sign-in takes one: any other kind is refused toward rotate.
 */
export const refresh = action({
  args: { ...valueArgs, expected_updated_at: v.optional(v.number()) },
  handler: async (ctx, args): Promise<any> => writeValue(ctx, args, "ready", "refreshed"),
});

/** Fill a requested secret; the session that asked is told it is ready (never the value) and wakes. */
export const fulfill = action({
  args: { ...valueArgs, access: v.optional(accessInputValidator) },
  handler: async (ctx, args): Promise<any> => writeValue(ctx, args, "requested", "fulfilled"),
});

/** Name, note, env and sites; never the value. The web's dispatch side effect calls this too. */
export const updateMeta = mutation({
  args: {
    api_token: v.optional(v.string()),
    ref: v.string(),
    name: v.optional(v.string()),
    note: v.optional(v.string()),
    env: v.optional(v.array(v.string())),
    sites: v.optional(v.array(v.string())),
  },
  handler: async (ctx, args) => {
    const userId = await requireCaller(ctx, args.api_token);
    const row = await findSecret(ctx, userId, args.ref, "manage");
    if ("error" in row) return row;
    const patch: Partial<SecretRow> = cleanSecretEdit(args);
    const person = await isPerson(ctx);
    // A new name frees the old one for a twin holding another value; new env or sites point the value somewhere else.
    const moves = (patch.name !== undefined && patch.name !== row.name)
      || ("env" in patch && String(patch.env ?? "") !== String(row.env ?? ""))
      || ("sites" in patch && String(patch.sites ?? "") !== String(row.sites ?? ""));
    const held = moves ? heldForPerson(row, person, "renames it or changes its env or sites") : null;
    if (held) return { error: held };
    // A saved sign-in's next write-back captures the browser's cookies for every
    // site it names, so a site added to one is a person's call, never a token's.
    const widens = patch.sites?.some((s) => !row.sites?.includes(s));
    if (widens && row.kind === "signin" && row.status === "ready" && !person) {
      return { error: `Only a person adds a site to a saved sign-in: add it in ${row.name}'s panel on the Vault page, or save a sign-in for that site with cast vault save-signin` };
    }
    // A person setting a sign-in's sites vouches for them; a token naming a new one (a request's) answers for it.
    if (row.kind === "signin" && (person ? "sites" in patch : widens)) patch.sites_by_token = await scopedBy(ctx, userId, person, patch.sites);
    const problem = metaProblem({ name: patch.name, env: patch.env, sites: patch.sites, note: patch.note })
      ?? ("sites" in patch ? loginSitesProblem(row.kind, patch.sites) : null)
      ?? secretEnvProblem({ name: patch.name ?? row.name, kind: row.kind, env: "env" in patch ? patch.env : row.env });
    if (problem) return { error: problem };
    if (patch.name && patch.name !== row.name) {
      const twin = await byName(ctx, row.workspace, patch.name);
      if (twin) return { error: `${patch.name} is already taken here (${twin.short_id}): pick another name, or remove that one first` };
    }
    await ctx.db.patch(row._id, { ...patch, ...metaStamp(row, userId) });
    // Redaction markers carry the name, so daemons fetch the values again.
    if (patch.name && patch.name !== row.name) await bumpRedaction(ctx, row.workspace);
    await recordSecretEvent(ctx, { ...row, name: patch.name ?? row.name }, "updated", { actor: userId });
    return { id: String(row._id), short_id: row.short_id, name: patch.name ?? row.name };
  },
});

/**
 * Delete a secret, or decline an open request: the sessions that asked are
 * told no and wake. Its events stay, carrying its name. A decline passes
 * `only: "requested"`, so one pressed on a stale card, or replayed from an
 * outbox after someone filled the request, keeps the value and its previous
 * ones and answers `removed: false` instead of an error.
 */
export const remove = mutation({
  args: { api_token: v.optional(v.string()), ref: v.string(), only: v.optional(v.literal("requested")) },
  handler: async (ctx, args) => {
    const userId = await requireCaller(ctx, args.api_token);
    const judge = await vaultAccessFor(ctx, userId);
    const row = await findSecret(ctx, userId, args.ref, "see", { judge });
    if ("error" in row) return row;
    // An open request holds no value, so anyone in the team declines it; a renewal or a stored value is its managers'.
    const role = judge.roleOf(row);
    if (!(row.status === "requested" && !row.renewal) && role !== "manage") return { error: await accessRefusal(ctx, row, role, "manage") };
    if (args.only && row.renewal) {
      // Declining a renewal keeps the secret and its value: only the ask goes.
      await ctx.db.patch(row._id, { renewal: undefined });
      await tellAskers(ctx, row.renewal.from, userId, formatVaultDeclined(row.name), `vault-declined:${String(row._id)}:${row.renewal.at}`);
      return { removed: false, declined: true, short_id: row.short_id, name: row.name, status: row.status };
    }
    if (args.only && row.status !== args.only) return { removed: false, short_id: row.short_id, name: row.name, status: row.status };
    // Deleting frees the name for a twin holding a value the agent chose; a request holds no value, so declining one stays open.
    const held = row.status === "ready" ? heldForPerson(row, await isPerson(ctx), "deletes it") : null;
    if (held) return { error: held };
    if (row.status === "requested") await tellAskers(ctx, askersOf(row), userId, formatVaultDeclined(row.name), `vault-declined:${String(row._id)}`);
    await recordSecretEvent(ctx, row, "deleted", { actor: userId, restricted: isRestricted(row.access as any) });
    for (const r of await ctx.db.query("secret_versions").withIndex("by_secret", (q) => q.eq("secret_id", row._id)).collect()) await ctx.db.delete(r._id);
    for (const r of await ctx.db.query("secret_values").withIndex("by_secret", (q) => q.eq("secret_id", row._id)).collect()) await ctx.db.delete(r._id);
    await clearApprovals(ctx, row, "all", `${row.name} was removed from the Vault`);
    await ctx.db.delete(row._id);
    await bumpRedaction(ctx, row.workspace);
    return { removed: true, short_id: row.short_id, name: row.name };
  },
});

/**
 * Ask first on or off. On, an agent's read from a session needs a person's
 * approval for that session (cliRead files the decision). Anyone may turn it
 * on, a token included; turning it off takes a person signed in to the app,
 * since an api token is what the gated agent itself holds, and, when the
 * secret has Touch ID on, an ask_first_off grant (passkeys.ts), spent with the
 * `grant` string the person's confirmation handed their client. The web's
 * dispatch side effect calls this.
 */
export const setAskFirst = mutation({
  args: { api_token: v.optional(v.string()), ref: v.string(), ask_first: v.boolean(), grant: v.optional(v.string()) },
  handler: async (ctx, args) => {
    const userId = args.ask_first ? await requireCaller(ctx, args.api_token) : await getAuthUserId(ctx);
    if (!userId) return { error: "Only a person turns Ask first off: switch it off in the secret's panel on the Vault page" };
    const row = await findSecret(ctx, userId, args.ref, "manage");
    if ("error" in row) return row;
    if (!!row.ask_first !== args.ask_first) {
      const refusal = !args.ask_first && row.touch_id ? await consumePresence(ctx, userId, "ask_first_off", String(row._id), args.grant) : null;
      if (refusal) return { error: refusal };
      await ctx.db.patch(row._id, { ask_first: args.ask_first, ...metaStamp(row, userId) });
      await recordSecretEvent(ctx, row, args.ask_first ? "ask_first_on" : "ask_first_off", { actor: userId });
      // Switched either way, earlier approvals end: re-armed, every session asks afresh.
      await clearApprovals(ctx, row, "all", args.ask_first ? `${row.name} was set to Ask first again: read it again to ask afresh` : `${row.name} is no longer Ask first: read it again`);
      // The daemon feed holds an Ask first value only for users it reached (redactionRows), so the switch changes what it holds.
      await bumpRedaction(ctx, row.workspace);
    }
    return { id: String(row._id), short_id: row.short_id, name: row.name, ask_first: args.ask_first };
  },
});

/**
 * Touch ID on or off, independent of Ask first. On, revealing the value,
 * approving an Ask first read of it and turning either guard off take a
 * passkey. Anyone may turn it on; off takes a person signed in to the app and
 * a touch_id_off grant. Open Ask first decisions follow the switch, so their
 * Approve asks (or stops asking) for Touch ID at once.
 */
export const setTouchId = mutation({
  args: { api_token: v.optional(v.string()), ref: v.string(), touch_id: v.boolean(), grant: v.optional(v.string()) },
  handler: async (ctx, args) => {
    const userId = args.touch_id ? await requireCaller(ctx, args.api_token) : await getAuthUserId(ctx);
    if (!userId) return { error: "Only a person turns Touch ID off: switch it off in the secret's panel on the Vault page" };
    const row = await findSecret(ctx, userId, args.ref, "manage");
    if ("error" in row) return row;
    if (!!row.touch_id !== args.touch_id) {
      const refusal = args.touch_id ? null : await consumePresence(ctx, userId, "touch_id_off", String(row._id), args.grant);
      if (refusal) return { error: refusal };
      await ctx.db.patch(row._id, { touch_id: args.touch_id, ...metaStamp(row, userId) });
      await recordSecretEvent(ctx, row, args.touch_id ? "touch_id_on" : "touch_id_off", { actor: userId });
      const pending = await ctx.db.query("secret_approvals").withIndex("by_secret_conversation", (q) => q.eq("secret_id", row._id)).collect();
      for (const a of pending) if (a.status === "pending") await refreshApprovalDecision(ctx, a.decision_id);
    }
    return { id: String(row._id), short_id: row.short_id, name: row.name, touch_id: args.touch_id };
  },
});

async function liveVersions(ctx: any, secretId: Id<"secrets">, now: number): Promise<Doc<"secret_versions">[]> {
  const rows: Doc<"secret_versions">[] = await ctx.db.query("secret_versions").withIndex("by_secret", (q: any) => q.eq("secret_id", secretId)).order("desc").collect();
  return rows.filter((r) => r.expires_at > now);
}

/** A secret's previous values, newest first: metadata only. */
export const versions = query({
  args: { api_token: v.optional(v.string()), ref: v.string() },
  handler: async (ctx, args): Promise<SecretVersionMeta[] | { error: string }> => {
    const userId = await requireCaller(ctx, args.api_token);
    const row = await findSecret(ctx, userId, args.ref, "use");
    if ("error" in row) return row;
    const rows = await liveVersions(ctx, row._id, Date.now());
    const names = await namesOf(ctx, rows.map((r) => r.rotated_by));
    return rows.map((r) => ({
      _id: String(r._id),
      rotated_at: r.rotated_at,
      rotated_by_name: names.get(String(r.rotated_by)),
      fingerprint: r.fingerprint,
      expires_at: r.expires_at,
    }));
  },
});

export const restoreVersion = internalMutation({
  args: { user_id: v.id("users"), ref: v.string(), version: v.optional(v.string()), person: v.boolean() },
  handler: async (ctx, args) => {
    const row = await findSecret(ctx, args.user_id, args.ref, "manage");
    if ("error" in row) return row;
    const held = heldForPerson(row, args.person, "restores an earlier value");
    if (held) return { error: held };
    const now = Date.now();
    const kept = await liveVersions(ctx, row._id, now);
    const ver = args.version ? kept.find((k) => String(k._id) === args.version) : kept[0];
    if (!ver) {
      return { error: args.version ? `That version of ${row.name} is gone (versions last 7 days): cast vault restore ${row.name} lists the ones left` : `${row.name} has no earlier value to restore: rotate keeps one for 7 days` };
    }
    if (ver.workspace !== row.workspace || !hasValue(row)) return { error: undecryptable(row) };
    // A swap: the current value becomes a version, so a wrong restore is undone the same way.
    await keepVersion(ctx, row, args.user_id, now);
    await clearApprovals(ctx, row, "approved");
    await ctx.db.delete(ver._id);
    await ctx.db.patch(row._id, {
      value_id: await valueIdOf(ctx, row, ver),
      value_enc: undefined,
      version_count: row.version_count ?? 1,
      fingerprint: ver.fingerprint,
      value_digest: ver.value_digest,
      // The value comes back with its exposure: anyone who held it then still does.
      exposed_at: ver.exposed_at,
      signin_expires_at: ver.signin_expires_at,
      has_otp: ver.has_otp,
      updated_by: args.user_id,
      updated_at: now,
      value_updated_at: nextValueVersion(row, now),
      rotated_at: now,
    });
    await recordSecretEvent(ctx, row, "restored", { actor: args.user_id });
    await bumpRedaction(ctx, row.workspace);
    return { id: String(row._id), short_id: row.short_id, name: row.name, restored_from: ver.rotated_at };
  },
});

/** Put a previous value back (the newest, or `version` from `versions`); the value it replaces becomes a version. */
export const restore = action({
  args: { api_token: v.optional(v.string()), ref: v.string(), version: v.optional(v.string()) },
  handler: async (ctx, args): Promise<{ id: string; short_id: string; name: string; restored_from: number } | { error: string }> => {
    const userId = await ctx.runQuery(internal.secrets.callerOf, { api_token: args.api_token });
    if (!userId) return { error: "Unauthorized: sign in, or run `cast auth` on this machine" };
    return await ctx.runMutation(internal.secrets.restoreVersion, { user_id: userId, ref: args.ref, version: args.version, person: await isPerson(ctx) });
  },
});

/** Versions past their 7 days (crons.ts), a page at a time. */
export const purgeExpiredVersions = internalMutation({
  args: {},
  handler: async (ctx) => {
    const expired = await ctx.db.query("secret_versions").withIndex("by_expires_at", (q: any) => q.lte("expires_at", Date.now())).take(200);
    for (const ver of expired) {
      await ctx.db.delete(ver._id);
      if (ver.value_id) await ctx.db.delete(ver.value_id);
      const row = await ctx.db.get(ver.secret_id);
      if (row) await ctx.db.patch(row._id, { version_count: Math.max(0, (row.version_count ?? 1) - 1) });
    }
    // The redaction feed carries live versions; one gone changes what it holds.
    for (const workspace of new Set(expired.map((ver) => ver.workspace))) await bumpRedaction(ctx, workspace);
    if (expired.length === 200) await ctx.scheduler.runAfter(5_000, internal.secrets.purgeExpiredVersions, {});
    return { purged: expired.length };
  },
});

/**
 * An agent (or a person) asks for a secret that does not exist yet: a row
 * with no value, pinned at the top of the Vault page with a field to fill,
 * and a notice to the people the asking session answers to. Asking again
 * for the same name refreshes the open request rather than stacking one.
 */
export const request = mutation({
  args: {
    api_token: v.optional(v.string()),
    name: v.string(),
    /** Left out, a new request is a key and an open one keeps its kind. */
    kind: v.optional(kindValidator),
    why: v.optional(v.string()),
    /** The stored value stopped working: ask a person to replace it in place, in whichever workspace holds it. */
    renew: v.optional(v.boolean()),
    env: v.optional(v.array(v.string())),
    sites: v.optional(v.array(v.string())),
    conversation: v.optional(v.string()),
    /** Who may use it once filled: a proposal the person filling it sees and may replace. */
    access: v.optional(accessInputValidator),
    ...workspaceArgs,
  },
  handler: async (ctx, args) => {
    const userId = await requireCaller(ctx, args.api_token);
    const name = args.name.trim();
    const env = cleanSecretList(args.env);
    const sites = cleanSecretSites(args.sites);
    const why = args.why?.trim() || undefined;
    const problem = metaProblem({ name, env, sites, note: why });
    if (problem) return { error: problem };
    const conversation = await resolveConversation(ctx, userId, args.conversation);
    const now = Date.now();
    if (args.renew) {
      // Only an explicit renewal replaces a value: a plain ask for a name that exists is told it exists.
      if (!why) return { error: `Say what failed with --why, so the person knows why ${name} needs a new value` };
      const held = await findSecret(ctx, userId, name, "use", { status: "ready" });
      if ("error" in held) return held;
      if (held.status !== "ready") return { error: `${held.name} has no value yet (${held.short_id} is a request): ask without --renew` };
      await ctx.db.patch(held._id, { renewal: renewalOf(held, userId, conversation?._id, why, now) });
      await recordSecretEvent(ctx, held, "requested", { actor: userId, conversation_id: conversation?._id });
      if (conversation) await notifyAsked(ctx, held, conversation, `needs a new ${held.name}: ${why}`);
      return { id: String(held._id), short_id: held.short_id, name: held.name, workspace: held.workspace, requested: true, renewal: true };
    }
    // A name the caller cannot use, anywhere they hold it: ask its managers rather than file a second row.
    const locked = await findSecret(ctx, userId, name, "see", { status: "ready", prefer: args.team_id ? `team:${args.team_id}` : undefined });
    if (!("error" in locked) && locked.status === "ready" && !atLeast(await roleFor(ctx, userId, locked), "use")) {
      if (!why) return { error: `Say what it is for with --why, so ${locked.name}'s managers know why your task needs it` };
      return await fileAccessAsk(ctx, locked, userId, conversation, why);
    }
    const where = await resolveWriteKey(ctx, userId, args);
    if ("error" in where) return where;
    let row = await byName(ctx, where.workspace, name);
    if (row?.status === "ready") {
      return { exists: true, id: String(row._id), short_id: row.short_id, name, message: `${name} already exists (${row.short_id}): read it with cast vault get ${name}. If it stopped working, ask for a new value: cast vault request ${name} --renew --why "<what failed>"` };
    }
    // The first asker's kind decides the form the person fills: a later ask
    // naming another kind is refused rather than turning a login into a key.
    if (row && args.kind && args.kind !== row.kind) {
      return { error: `${name} is already requested as a ${row.kind} (${row.short_id}): ask with --kind ${row.kind}, or pick another name` };
    }
    const kind = row?.kind ?? args.kind ?? "key";
    const envProblem = secretEnvProblem({ name, kind, env }) ?? loginSitesProblem(kind, sites ?? row?.sites);
    if (envProblem) return { error: envProblem };
    // The sites a sign-in is asked for are the ones its fill's cookies go under (scopedBy).
    const person = await isPerson(ctx);
    const scope = kind === "signin" && sites?.some((s) => !row?.sites?.includes(s)) ? { sites_by_token: await scopedBy(ctx, userId, person, sites) } : {};
    if (row) {
      // Asked again: the first asker stays the asker, a new session joins the
      // ones the fill wakes, and what this ask leaves out keeps the first's.
      const askers = askersOf(row);
      const joins = !!conversation && !askers.some((c) => String(c) === String(conversation._id)) && askers.length < MAX_LIST;
      await ctx.db.patch(row._id, {
        env: env ?? row.env,
        sites: sites ?? row.sites,
        ...scope,
        request_why: why ?? row.request_why,
        requested_by: row.requested_by ?? userId,
        ...(!joins ? {}
          : row.requested_from_conversation ? { also_requested_from: [...(row.also_requested_from ?? []), conversation!._id] }
          : { requested_from_conversation: conversation!._id }),
        updated_by: userId,
        updated_at: now,
      });
    } else {
      const proposed = args.access && where.team_id ? await accessForWrite(ctx, where.workspace, args.access, userId, now, userId) : null;
      if (proposed && "error" in proposed) return proposed;
      const short_id = await nextShortId(ctx.db as any, "sec");
      const id = await ctx.db.insert("secrets", {
        workspace: where.workspace,
        team_id: where.team_id,
        ...(proposed ? { access: proposed.access } : {}),
        short_id,
        name,
        kind,
        status: "requested",
        env,
        sites,
        ...scope,
        request_why: why,
        requested_by: userId,
        requested_from_conversation: conversation?._id,
        created_by: userId,
        created_at: now,
        updated_by: userId,
        updated_at: now,
      });
      row = (await ctx.db.get(id))!;
    }
    await recordSecretEvent(ctx, row, "requested", { actor: userId, conversation_id: conversation?._id });
    if (kind === "signin") await ctx.scheduler.runAfter(0, internal.signinAutofill.asked, { workspace: row.workspace });
    if (conversation) await notifyAsked(ctx, row, conversation, `needs ${name} from the Vault${why ? `: ${why}` : ""}`);
    return { id: String(row._id), short_id: row.short_id, name, requested: true };
  },
});

/**
 * Save sign-in "From my Chrome": ask one of the person's online laptops to
 * read a site's cookies out of their Chrome and store them here itself (the
 * `vault_capture_signin` daemon command, secrets/signinCommand.ts). Only the
 * site, the name and the workspace go through this row; the cookies go from
 * that laptop into the encrypted secret, and the outcome comes back on the
 * command (users.getCommandResult). Never parked on an offline laptop, the
 * way a browser carry is not (cloud.pickOnlineLocalDevice).
 */
export const requestSigninCapture = mutation({
  // check: only count the site's cookies there (vault_check_signin), so the dialog shows what a share hands over before it is confirmed.
  args: { site: v.string(), name: v.optional(v.string()), device_id: v.string(), check: v.optional(v.boolean()), access: v.optional(accessInputValidator), ...workspaceArgs },
  handler: async (ctx, args) => {
    const userId = await getAuthUserId(ctx);
    if (!userId) return { error: "Sign in to codecast to save a sign-in" };
    const site = cleanSecretSites([args.site])?.[0];
    if (!site) return { error: "Name the site like github.com" };
    const siteWrong = siteProblem(site);
    if (siteWrong) return { error: siteWrong };
    const name = args.name?.trim() || undefined;
    if (name) {
      const p = secretNameProblem(name);
      if (p) return { error: p };
    }
    const where = await resolveWriteKey(ctx, userId, args);
    if ("error" in where) return where;
    const devices = await ctx.db.query("devices").withIndex("by_user_id", (q: any) => q.eq("user_id", userId)).collect();
    const laptop = pickOnlineLocalDevice(devices as any, Date.now(), args.device_id);
    if (!laptop) return { error: "That laptop is not online: wake it or pick another, or sign in through the agent browser" };
    const commandArgs = { site, ...(name ? { name } : {}), ...(where.team_id ? { team_id: where.team_id } : { personal: true }), ...(args.access && where.team_id ? { access: args.access } : {}) };
    const command_id = await ctx.db.insert("daemon_commands", {
      user_id: userId,
      command: args.check ? ("vault_check_signin" as const) : ("vault_capture_signin" as const),
      args: JSON.stringify(commandArgs),
      created_at: Date.now(),
      target_device_id: laptop.device_id,
      ...(args.check ? {} : { person_asked: true }),
    });
    // The laptop's daemon names this command's id as `vouch` on its write, so a restricted sign-in's new value is the person's, once.
    return { command_id, device_id: laptop.device_id, label: laptop.label };
  },
});

// ── Values out ───────────────────────────────────────────────────────────────

export const readTargets = internalQuery({
  args: { user_id: v.id("users"), refs: v.array(v.string()), conversation: v.optional(v.string()), prefer: v.optional(v.string()) },
  handler: async (ctx, args) => {
    const rows: ({ id: Id<"secrets">; short_id: string; name: string; kind: SecretKind; workspace: string; env?: string[]; sites?: string[]; sites_by_token?: Id<"users">; value_updated_at: number } & ValueRef)[] = [];
    for (const ref of args.refs) {
      const row = await findSecret(ctx, args.user_id, ref, "see", { prefer: args.prefer });
      if ("error" in row) return row;
      // A name and its sec-N are one secret: read, counted, logged and asked for once.
      if (rows.some((r) => r.id === row._id)) continue;
      if (row.status !== "ready" || !hasValue(row)) {
        return { error: `${row.name} has no value yet (${row.short_id} is a request): wait for a person to fill it on the Vault page` };
      }
      rows.push({ id: row._id, short_id: row.short_id, name: row.name, kind: row.kind, workspace: row.workspace, ...valueRefOf(row), env: row.env, sites: row.sites, sites_by_token: row.sites_by_token, value_updated_at: valueVersion(row) });
    }
    const conversation = await resolveConversation(ctx, args.user_id, args.conversation);
    return { rows, conversation_id: conversation?._id };
  },
});

export const recordReads = internalMutation({
  args: {
    user_id: v.id("users"),
    ids: v.array(v.id("secrets")),
    kind: v.union(v.literal("read"), v.literal("revealed")),
    conversation_id: v.optional(v.id("conversations")),
    purpose: v.optional(purposeValidator),
    why: v.optional(v.string()),
    // revealed: the Touch ID grant string a Touch ID secret's reveal spends.
    grant: v.optional(v.string()),
  },
  handler: async (ctx, args): Promise<SecretNeedsApproval | { error: string } | null> => {
    // Access, outside input and Ask first, judged on the rows as they are now, before any value leaves.
    const rows = (await Promise.all(args.ids.map((id) => ctx.db.get(id)))).filter((r): r is SecretRow => !!r);
    const held = await readGate(ctx, args.user_id, rows, args.kind, args.conversation_id, args.purpose ?? "get", args.why);
    if (held) return held;
    if (args.kind === "revealed") {
      // A reveal of a Touch ID secret takes a passkey: the click may be an agent driving the person's own browser.
      for (const id of args.ids) {
        const row = await ctx.db.get(id);
        const refusal = row?.touch_id ? await consumePresence(ctx, args.user_id, "reveal", String(row._id), args.grant) : null;
        if (refusal) return { error: refusal };
      }
    }
    const now = Date.now();
    for (const id of args.ids) {
      const row = await ctx.db.get(id);
      if (!row) continue;
      // A browser's read of a saved sign-in is the moment an agent was signed in with it.
      const kind = args.kind === "read" && args.purpose === "signin" ? "signed_in" : args.kind;
      // An Ask first value reaching this user's agents the first time joins their daemon's feed (redactionRows); a reveal reached only their screen.
      if (kind !== "revealed" && row.ask_first && !(await reachedUser(ctx, row, args.user_id))) await bumpRedaction(ctx, row.workspace);
      await recordSecretEvent(ctx, row, kind, { actor: args.user_id, conversation_id: args.conversation_id, purpose: args.purpose });
      if (args.kind === "read") await ctx.scheduler.runAfter(USE_TALLY_DELAY_MS, internal.secrets.tallyUse, { id: row._id, through: now });
    }
    return null;
  },
});

/**
 * A read leaves its use on the row later. Patching the row inside the read
 * made every concurrent read of one secret conflict on it, and a burst (a
 * fleet starting with the same key, 22 in one minute on 2026-12-02) failed
 * the reads themselves after Convex's retries. The read's event is the
 * record; `tallyUse` runs USE_TALLY_DELAY_MS later and folds the read events
 * since the row's last_used_at into use_count, last_used_at and
 * last_used_by_conversation. By then every read that started before the
 * cutoff has committed, so nothing is counted twice or skipped, and the
 * first tally of a burst counts it all: the later ones find nothing and
 * write nothing.
 */
const USE_TALLY_DELAY_MS = 10_000;
const USE_TALLY_SETTLE_MS = 3_000;
const USE_KINDS = new Set(["read", "signed_in"]);

export const tallyUse = internalMutation({
  args: { id: v.id("secrets"), through: v.number() },
  handler: async (ctx, args) => {
    const row = await ctx.db.get(args.id);
    if (!row) return 0;
    const from = row.last_used_at ?? 0;
    const through = Math.max(args.through, Date.now() - USE_TALLY_SETTLE_MS);
    if (through <= from) return 0;
    const events = await ctx.db.query("secret_events").withIndex("by_secret_at", (q) => q.eq("secret_id", args.id).gt("at", from).lte("at", through)).collect();
    const uses = events.filter((e) => USE_KINDS.has(e.kind));
    const last = uses.at(-1);
    if (!last) return 0;
    await ctx.db.patch(row._id, { last_used_at: last.at, last_used_by_conversation: last.conversation_id, use_count: (row.use_count ?? 0) + uses.length });
    return uses.length;
  },
});

/** Decrypt rows whose read was already recorded; one that no longer decrypts refuses the whole read. */
async function openRows(ctx: any, rows: ({ name: string; workspace: string } & ValueRef)[]): Promise<{ payloads: SecretPayload[] } | { error: string }> {
  const encs = await loadCiphertexts(ctx, rows);
  const out: SecretPayload[] = [];
  for (const [i, row] of rows.entries()) {
    const payload = encs[i] ? await decryptSecret(encs[i], row.workspace) : null;
    if (!payload) return { error: undecryptable(row) };
    out.push(payload);
  }
  return { payloads: out };
}

/**
 * One secret's value for a signed-in person on the web. The reveal is
 * recorded before the value leaves. An Ask first secret's reveal spends a
 * reveal grant for it (passkeys.ts) with the `grant` string its Touch ID
 * confirmation handed this caller, so the press needs Touch ID.
 */
export const reveal = action({
  args: { ref: v.string(), grant: v.optional(v.string()) },
  handler: async (ctx, args): Promise<{ payload: SecretPayload } | { error: string }> => {
    const userId = await getAuthUserId(ctx);
    if (!userId) return { error: "Sign in to codecast to reveal a secret" };
    const got = await ctx.runQuery(internal.secrets.readTargets, { user_id: userId, refs: [args.ref] });
    if ("error" in got) return got;
    const held = await ctx.runMutation(internal.secrets.recordReads, { user_id: userId, ids: got.rows.map((r) => r.id), kind: "revealed", grant: args.grant });
    if (held) return held as { error: string };
    const opened = await openRows(ctx, got.rows);
    if ("error" in opened) return opened;
    return { payload: opened.payloads[0] };
  },
});

/**
 * Values for an agent: `cast vault get|run|env|otp` and the browser's
 * sign-in. Each secret read records one event naming the session, and bumps
 * its use, before any value is returned. An Ask first secret this session has
 * no approval for answers `SecretNeedsApproval` instead (no values at all),
 * with the decision a person answers; `why` is that decision's first context line.
 * `prefer` is the workspace key (`team:<id>`) whose row a name held in several
 * workspaces means: the repo profile's.
 */
export const cliRead = action({
  args: {
    api_token: v.string(),
    refs: v.array(v.string()),
    conversation: v.optional(v.string()),
    purpose: purposeValidator,
    why: v.optional(v.string()),
    prefer: v.optional(v.string()),
  },
  handler: async (ctx, args): Promise<any> => {
    const userId = await ctx.runQuery(internal.secrets.callerOf, { api_token: args.api_token });
    if (!userId) return { error: "Unauthorized: run `cast auth` on this machine" };
    const refs = [...new Set(args.refs.map((r) => r.trim()).filter(Boolean))];
    if (!refs.length) return { error: "Name the secrets to read: cast vault lists them" };
    if (refs.length > MAX_LIST) return { error: `Read at most ${MAX_LIST} secrets at once` };
    const got = await ctx.runQuery(internal.secrets.readTargets, { user_id: userId, refs, conversation: args.conversation, prefer: args.prefer });
    if ("error" in got) return got;
    if (args.purpose === "signin") {
      for (const row of got.rows) {
        const foreign = foreignScope(row, userId);
        if (foreign) return { error: foreign };
      }
    }
    const held = await ctx.runMutation(internal.secrets.recordReads, {
      user_id: userId,
      ids: got.rows.map((r) => r.id),
      kind: "read",
      conversation_id: got.conversation_id,
      purpose: args.purpose,
      why: args.why,
    });
    if (held) return held;
    const opened = await openRows(ctx, got.rows);
    if ("error" in opened) return opened;
    return {
      secrets: got.rows.map((r, i) => ({
        id: String(r.id),
        short_id: r.short_id,
        name: r.name,
        kind: r.kind,
        env: r.env,
        sites: r.sites,
        // A sign-in's write-back passes this to refresh as expected_updated_at.
        value_updated_at: r.value_updated_at,
        payload: opened.payloads[i],
      })),
    };
  },
});

/** Whether one of the user's own sessions holds a live approval (approvalHolds) to read this Ask first secret; with `live` false, whether any ever got one for its current value (a new value or a switch drops them). */
async function approvedForUser(ctx: any, row: SecretRow, userId: Id<"users">, now: number, live = true): Promise<boolean> {
  const approvals = await ctx.db.query("secret_approvals").withIndex("by_secret_conversation", (q: any) => q.eq("secret_id", row._id)).collect();
  for (const a of approvals) {
    if (a.status !== "approved") continue;
    const conversation: any = await ctx.db.get(a.conversation_id);
    if (conversation && String(conversation.user_id) === String(userId) && (!live || approvalHolds(a, conversation, now))) return true;
  }
  return false;
}

/**
 * Event kinds that mean a value reached a user's terminal or agents, which
 * puts an Ask first value in their daemon's feed: an agent of theirs read it
 * or signed in with it, or their daemon loaded it to redact. A reveal reached
 * the person's screen only and stays in the trail alone: the feed's token is
 * the gated agent's too, so counting it would hand a Touch ID reveal to the agent.
 */
const FEED_KINDS = ["read", "signed_in", "redaction_sync"] as const;

/** Whether a value of the row reached `userId` by one of `kinds`: by default its current value (since it was written); with `before`, one it held until then. */
async function reachedUser(
  ctx: any,
  row: SecretRow,
  userId: Id<"users">,
  { kinds = FEED_KINDS, before }: { kinds?: readonly (typeof FEED_KINDS)[number][]; before?: number } = {},
): Promise<boolean> {
  for (const kind of kinds) {
    const hit = await ctx.db
      .query("secret_events")
      .withIndex("by_secret_actor_kind_at", (q: any) => {
        const at = q.eq("secret_id", row._id).eq("actor_user_id", userId).eq("kind", kind);
        return before === undefined ? at.gte("at", valueVersion(row)) : at.lte("at", before);
      })
      .first();
    if (hit) return true;
  }
  return false;
}

/**
 * The rows whose values go to the user's daemon, each with its current value
 * and the previous ones still restorable: a value rotated away after a leak
 * still sits in logs and files an agent may print. An Ask first secret goes
 * once its current value has reached the user's agents (an approval for one
 * of their sessions, a read, a copy already in their daemon; not their own
 * reveal on screen, FEED_KINDS) and stays until
 * a new value: an approval that lapsed, a session that ended or a switch to
 * Ask first after a leak leaves the value in agents' hands and terminals, so
 * it must stay redacted. A value it held before (kept) stays too, so a rotate
 * after a leak keeps the leaked value redacted. A user a value never reached
 * is not sent it, since the feed's token is the gated agent's too. `unsent`
 * marks a row whose current value this user's daemon has not loaded yet
 * (recordRedactionSync); a kept value was recorded when it was current. Value
 * refs only; the action loads the ciphertexts a batch at a time.
 */
/** `byRole`: its current value is in the feed only because the user may use it now, so a narrowing mid-fetch takes it out (recordRedactionSync). */
// `byRole`: held only because the user has use, so recordRedactionSync judges it again; if that drops it, only the
// values at `ifDropped` (kept versions that reached the user) still go out.
type FeedRow = { id: Id<"secrets">; name: string; kind: SecretKind; workspace: string; values: ValueRef[]; unsent: boolean; byRole: boolean; ifDropped: number[] };

/**
 * One row's place in a user's feed, or null: its current value when they
 * hold it, and the kept values that reached them. Who uses it holds it as
 * today (Ask first gating that); whoever's agents read the current value keeps
 * it redacted until the next value, whatever their role now. A person who
 * lost use and held only a daemon copy stops.
 */
async function feedRow(ctx: any, r: SecretRow, userId: Id<"users">, judge: VaultJudge, now: number): Promise<FeedRow | null> {
  if (r.status !== "ready" || !hasValue(r) || isManaged(r)) return null;
  const uses = atLeast(judge.roleOf(r), "use");
  const restricted = isRestricted(r.access as any);
  const readIt = restricted && (await reachedUser(ctx, r, userId, { kinds: ["read", "signed_in"] }));
  const held = (uses && (!r.ask_first || (await approvedForUser(ctx, r, userId, now, false)) || (await reachedUser(ctx, r, userId)))) || readIt;
  const byRole = held && restricted && !readIt;
  const kept: ValueRef[] = [];
  const reached: number[] = [];
  for (const ver of await liveVersions(ctx, r._id, now)) {
    if (ver.workspace !== r.workspace) continue;
    const reachedIt = (!held || byRole) && (await reachedUser(ctx, r, userId, { before: ver.rotated_at }));
    if (held || reachedIt) kept.push(valueRefOf(ver));
    if (reachedIt) reached.push(kept.length);
  }
  if (!held && !kept.length) return null;
  const unsent = held && !(await reachedUser(ctx, r, userId, { kinds: ["redaction_sync"] }));
  return { id: r._id, name: r.name, kind: r.kind, workspace: r.workspace, values: held ? [valueRefOf(r), ...kept] : kept, unsent, byRole, ifDropped: byRole ? reached : [] };
}

export const redactionRows = internalQuery({
  args: { user_id: v.id("users") },
  handler: async (ctx, args) => {
    const now = Date.now();
    const judge = await vaultAccessFor(ctx, args.user_id);
    const rows: FeedRow[] = [];
    for (const r of await rowsFor(ctx, args.user_id)) {
      const row = await feedRow(ctx, r, args.user_id, judge, now);
      if (row) rows.push(row);
    }
    return { version: await redactionVersionFor(ctx, args.user_id), rows };
  },
});

/**
 * A redaction_sync event the first time a value reaches a user's daemon: one
 * per secret, user and value, so the trail names every copy that left,
 * including one an agent pulled with the same token. A refetch of a value
 * already sent records nothing: the daemon refetches on every redaction
 * version change in the workspace, and an event per fetch would push the
 * approvals and reads out of the secret's activity within hours.
 */
export const recordRedactionSync = internalMutation({
  args: { user_id: v.id("users"), unsent: v.array(v.id("secrets")), by_role: v.array(v.id("secrets")) },
  // The first copy of each unsent value is recorded; the rows held only because the user may use them are judged
  // again, by role alone, so a narrowing that landed while the action decrypted sends nothing it took away.
  handler: async (ctx, args): Promise<string[]> => {
    const judge = await vaultAccessFor(ctx, args.user_id);
    const dropped: string[] = [];
    for (const id of args.by_role) {
      const row = await ctx.db.get(id);
      if (!row || !atLeast(judge.roleOf(row), "use")) dropped.push(String(id));
    }
    for (const id of args.unsent) {
      if (dropped.includes(String(id))) continue;
      const row = await ctx.db.get(id);
      // Stamped no earlier than the value's version (which runs a millisecond ahead of its write), so a sync in the
      // rotate's own millisecond counts for the value it carried.
      if (row && !(await reachedUser(ctx, row, args.user_id, { kinds: ["redaction_sync"] }))) await recordSecretEvent(ctx, row, "redaction_sync", { actor: args.user_id, at: Math.max(Date.now(), valueVersion(row)) });
    }
    return dropped;
  },
});

/**
 * Every value the caller can read, current and kept (redactionRows), flattened for the daemon's
 * known-value redaction (memory only), with the version it matches. Not an
 * agent's read (no use is counted), but each value's first copy to this user
 * is recorded before it leaves (recordRedactionSync).
 */
export const redactionValues = action({
  args: { api_token: v.string() },
  handler: async (ctx, args): Promise<{ version: string; values: { name: string; value: string }[] } | { error: string }> => {
    const userId = await ctx.runQuery(internal.secrets.callerOf, { api_token: args.api_token });
    if (!userId) return { error: "Unauthorized: run `cast auth` on this machine" };
    const got = await ctx.runQuery(internal.secrets.redactionRows, { user_id: userId });
    const values: { name: string; value: string }[] = [];
    const encs = await loadCiphertexts(ctx, got.rows.flatMap((row) => row.values));
    // Judged again, and each first copy recorded, before any value leaves.
    const unsent = got.rows.filter((r) => r.unsent).map((r) => r.id);
    const byRole = got.rows.filter((r) => r.byRole).map((r) => r.id);
    const dropped = new Set<string>(unsent.length || byRole.length ? await ctx.runMutation(internal.secrets.recordRedactionSync, { user_id: userId, unsent, by_role: byRole }) : []);
    let at = 0;
    for (const row of got.rows) {
      const found = new Set<string>();
      let opened = false;
      // A row judged away keeps only the kept versions that reached this user; its current value stays.
      const keep = dropped.has(String(row.id)) ? new Set(row.ifDropped) : null;
      const encsOf = encs.slice(at, (at += row.values.length));
      for (const [i, enc] of encsOf.entries()) {
        if (keep && !keep.has(i)) continue;
        const payload = enc ? await decryptSecret(enc, row.workspace) : null;
        if (!payload) continue;
        opened = true;
        for (const value of redactionValuesOf(row.kind, payload)) found.add(value);
      }
      if (!opened) continue;
      for (const value of found) values.push({ name: row.name, value });
    }
    return { version: got.version, values };
  },
});

/**
 * One-off, after the ciphertext moved to secret_values (run with
 * packages/convex/run.sh secrets:moveValuesOut): moves each row's and each
 * version's inline value_enc there, a page at a time, secrets first.
 */
export const moveValuesOut = internalMutation({
  args: { table: v.optional(v.union(v.literal("secrets"), v.literal("secret_versions"))), cursor: v.optional(v.union(v.string(), v.null())) },
  handler: async (ctx, args) => {
    const table = args.table ?? "secrets";
    const page = await (ctx.db.query(table) as any).paginate({ cursor: args.cursor ?? null, numItems: 20 });
    let moved = 0;
    for (const r of page.page as any[]) {
      if (!r.value_enc) continue;
      const secret = table === "secrets" ? r : { _id: r.secret_id, workspace: r.workspace };
      await ctx.db.patch(r._id, { value_id: await valueIdOf(ctx, secret, r), value_enc: undefined });
      moved++;
    }
    if (!page.isDone) await ctx.scheduler.runAfter(0, internal.secrets.moveValuesOut, { table, cursor: page.continueCursor });
    else if (table === "secrets") await ctx.scheduler.runAfter(0, internal.secrets.moveValuesOut, { table: "secret_versions" });
    return { table, moved, done: page.isDone };
  },
});
