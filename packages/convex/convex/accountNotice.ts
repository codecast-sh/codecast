// One plain email from the founder to people with an account. Internal functions only, started by hand, in this order:
//   count  how many people each group holds; sends nothing
//   test   one copy to one named account
//   send   one mail per address, once ever
//   status how far the send is
//   stop   takes every mail still waiting off the queue; resume puts those and the refused ones back and carries on
// sendNamed mails a second text to named accounts, once ever, after its own test copy. It has a queue of its own (kind
// "named"), which status, stop and resume take as `kind`, and leaves the daily limit of the first send alone.
// The text is an argument, never in this file, and must match the sum of the approved text. So is the list of test
// accounts: the content of one file with its sum, the same for count, test and send. Every function returns
// numbers only. An address is read at the moment its mail goes out, and is neither logged nor stored: the log
// (account_notice_mails) keeps its hash. The mail carries the text as approved, without the brand's header or footer.

import { v, type Infer } from "convex/values";
import { escapeHtml, resendTransportForBrand } from "@platform/email";
import { internal } from "./_generated/api";
import type { Doc, Id } from "./_generated/dataModel";
import type { MutationCtx, QueryCtx } from "./_generated/server";
import { internalQuery } from "./_generated/server";
import { internalAction, internalMutation } from "./functions";
import { BRAND } from "./emails/render";
import { sha256Hex } from "./lib/hash";
import { addressHolders, normalAddress } from "./accountDelete";
import { publicPersonName } from "./lib/personNaming";

const USERS_PER_PAGE = 25; // each reads a whole conversation row
const SECRETS_PER_PAGE = 100;
const VAULT_USE_PER_PAGE = 10;
const EVENTS_PER_ENTRY = 300;
const READ_KINDS: ReadonlySet<string> = new Set(["read", "signed_in", "revealed"]);
const MAILS_PER_PASS = 25;
const PAUSE_MS = 600; // Resend refuses bursts, and sign-in mails share its rate
const MAX_FAILURES_IN_A_ROW = 3;
const MAX_MAILS = 2000; // one mutation writes the whole list
const DAY_MS = 24 * 60 * 60 * 1000;
export const FIRST_NAME = "[first name]";

// `deleted`: signed in once, no sign-in left. `never_signed_in`: no sign-in and no trace of one.
const groupValidator = v.union(v.literal("normal"), v.literal("opted_out"), v.literal("deleted"), v.literal("never_signed_in"));
/** `used`: people who synced a conversation, connected GitHub or opened team chat. `everyone`: every account. */
const scopeValidator = v.union(v.literal("used"), v.literal("everyone"));
/** The two sends. Left out it is "send", which passes already scheduled rely on. */
const kindValidator = v.union(v.literal("send"), v.literal("named"));
const kindArgs = { kind: v.optional(kindValidator) };
const textArgs = { subject: v.string(), body: v.string(), sum: v.string() };
/** `test_list`: a file's content, one domain or users id per line, `#` starts a comment. `test_list_sum`: its sha256. */
const testListArgs = { test_list: v.string(), test_list_sum: v.string() };

type Group = Infer<typeof groupValidator>;
type Scope = Infer<typeof scopeValidator>;
type Kind = Infer<typeof kindValidator>;
type Listed = { user_ids: Id<"users">[]; address_hash: string; group: Group; used: boolean };
type Claimed = { id: Id<"account_notice_mails">; to: string; name?: string };
type Page = { listed: Listed[]; tests: number; no_address: number; cursor: string; done: boolean };
type PerGroup = Record<Group, number>;
type VaultCounted = { outside: number; in_teams_by_others: number };
type Counted = { everyone: PerGroup; used: PerGroup; tests: number; no_address: number };
type Status = { queued: number; claimed: number; sent: number; failed: number; stopped: number; changed: number; total: number };

// An address several accounts share is counted once, in the first of these groups that holds it: one opt-out counts for all.
const GROUPS: Group[] = ["opted_out", "normal", "deleted", "never_signed_in"];
const NEVER_A_PERSON = /(^|[@.])(example\.(com|org|net)|test|example|invalid|localhost|local)$/;

export const textSum = (subject: string, body: string) => sha256Hex(`${subject}\n\n${body}`);

/** The approved text with the reader's first name in place. No usable name: "Hi [first name]," becomes "Hi,". */
export function personalBody(body: string, name: string | undefined): string {
  const first = (name ?? "").trim().split(/\s+/)[0] ?? "";
  const usable = first && !first.includes("@") ? first : null;
  return usable ? body.split(FIRST_NAME).join(usable) : body.split(` ${FIRST_NAME}`).join("");
}

export async function assertApprovedText(text: { subject: string; body: string; sum: string }): Promise<void> {
  if ((await textSum(text.subject, text.body)) !== text.sum) throw new Error("The text is not the approved one");
  if (/\[[^\]]*\]/.test(text.subject + text.body.split(` ${FIRST_NAME}`).join(""))) throw new Error("The text still has a placeholder");
}

export async function testAccounts(list: { test_list: string; test_list_sum: string }): Promise<{ domains: string[]; user_ids: string[] }> {
  if ((await sha256Hex(list.test_list)) !== list.test_list_sum) throw new Error("The list of test accounts does not match its sum");
  const entries = list.test_list.split("\n").map((line) => line.split("#")[0].trim()).filter(Boolean);
  const domains = entries.filter((e) => e.includes(".")).map((e) => e.toLowerCase());
  // A line that would match nobody is an error, and the error does not show it.
  if (domains.some((d) => !/^[a-z0-9-]+(\.[a-z0-9-]+)+$/.test(d))) throw new Error("The list of test accounts has a line that is no domain");
  return { domains, user_ids: entries.filter((e) => !e.includes(".")) };
}

const hasSynced = async (ctx: QueryCtx, user_id: Id<"users">) =>
  !!(await ctx.db.query("conversations").withIndex("by_user_id", (q) => q.eq("user_id", user_id)).first());

const hasUsed = async (ctx: QueryCtx, user: Doc<"users">, synced: boolean) =>
  synced || !!user.github_id || !!user.github_username ||
  !!(await ctx.db.query("chat_reads").withIndex("by_user_channel", (q) => q.eq("user_id", user._id)).first());

async function groupOf(ctx: QueryCtx, user: Doc<"users">, synced: boolean): Promise<Group> {
  // Deleting an account takes its sign-in away before its row. A row that is gone holds no address to count.
  const login = await ctx.db.query("authAccounts").withIndex("userIdAndProvider", (q) => q.eq("userId", user._id)).first();
  if (!login) {
    const signedInOnce = synced || user.emailVerificationTime || user.github_id || user.github_username;
    return signedInOnce ? "deleted" : "never_signed_in";
  }
  return user.notification_preferences?.email_notifications === false ? "opted_out" : "normal";
}

/** Whether an account is a test, a bot or an address nobody can have. */
const isTest = (user: Doc<"users">, address: string, tests: { domains: string[]; user_ids: string[] }) =>
  !!user.is_bot || tests.user_ids.includes(user._id) || NEVER_A_PERSON.test(address) || tests.domains.includes(address.split("@")[1] ?? "");

export const page = internalQuery({
  args: { cursor: v.union(v.string(), v.null()), domains: v.array(v.string()), user_ids: v.array(v.string()) },
  handler: async (ctx, args): Promise<Page> => {
    if (args.cursor === null) {
      for (const id of args.user_ids) {
        const user_id = ctx.db.normalizeId("users", id);
        if (!user_id || !(await ctx.db.get(user_id))) throw new Error("The list of test accounts has a line that is no account");
      }
    }
    const found = await ctx.db.query("users").paginate({ cursor: args.cursor, numItems: USERS_PER_PAGE });
    const out: Page = { listed: [], tests: 0, no_address: 0, cursor: found.continueCursor, done: found.isDone };
    for (const user of found.page) {
      const address = normalAddress(user.email);
      if (isTest(user, address, args)) {
        out.tests++;
      } else if (!/^[^\s@]+@[^\s@]+$/.test(address)) {
        out.no_address++;
      } else {
        const synced = await hasSynced(ctx, user._id);
        out.listed.push({ user_ids: [user._id], address_hash: await sha256Hex(address), group: await groupOf(ctx, user, synced), used: await hasUsed(ctx, user, synced) });
      }
    }
    return out;
  },
});

/** One entry per address. Accounts sharing it count as used when any of them is. */
export function onePerAddress(listed: Listed[]): Listed[] {
  const byHash = new Map<string, Listed>();
  for (const group of GROUPS) {
    for (const entry of listed) {
      if (entry.group !== group) continue;
      const kept = byHash.get(entry.address_hash);
      byHash.set(entry.address_hash, kept ? { ...kept, user_ids: [...kept.user_ids, ...entry.user_ids], used: kept.used || entry.used } : entry);
    }
  }
  return [...byHash.values()];
}

async function everyone(ctx: { runQuery: any }, list: { test_list: string; test_list_sum: string }) {
  const tests = await testAccounts(list);
  const listed: Listed[] = [];
  const left_out = { tests: 0, no_address: 0 };
  let cursor: string | null = null;
  for (;;) {
    const got: Page = await ctx.runQuery(internal.accountNotice.page, { cursor, ...tests });
    listed.push(...got.listed);
    left_out.tests += got.tests;
    left_out.no_address += got.no_address;
    if (got.done) return { people: onePerAddress(listed), left_out };
    cursor = got.cursor;
  }
}

const perGroup = (people: Listed[]): PerGroup => ({
  normal: people.filter((p) => p.group === "normal").length,
  opted_out: people.filter((p) => p.group === "opted_out").length,
  deleted: people.filter((p) => p.group === "deleted").length,
  never_signed_in: people.filter((p) => p.group === "never_signed_in").length,
});

/** How many Vault entries hold a value outside this person's own workspace and teams, and how many in those teams
 *  someone else made. Reads no value and returns no name. */
export const vaultPage = internalQuery({
  args: { owner: v.id("users"), cursor: v.union(v.string(), v.null()) },
  handler: async (ctx, args): Promise<VaultCounted & { cursor: string; done: boolean }> => {
    const owner = await ctx.db.get(args.owner);
    if (!owner) throw new Error("No such owner");
    const memberships = await ctx.db.query("team_memberships").withIndex("by_user_id", (q) => q.eq("user_id", owner._id)).collect();
    const own = `user:${owner._id}`;
    const teams = new Set(memberships.map((m) => `team:${m.team_id}`));
    const found = await ctx.db.query("secrets").paginate({ cursor: args.cursor, numItems: SECRETS_PER_PAGE });
    const filled = found.page.filter((s) => s.status === "ready");
    return {
      outside: filled.filter((s) => s.workspace !== own && !teams.has(s.workspace)).length,
      in_teams_by_others: filled.filter((s) => teams.has(s.workspace) && s.created_by !== owner._id).length,
      cursor: found.continueCursor, done: found.isDone,
    };
  },
});

export const count = internalAction({
  args: { ...testListArgs, vault_owner: v.id("users") },
  handler: async (ctx, args): Promise<Counted & { vault: VaultCounted }> => {
    const vault: VaultCounted = { outside: 0, in_teams_by_others: 0 };
    for (let cursor: string | null = null, done = false; !done; ) {
      const got: VaultCounted & { cursor: string; done: boolean } = await ctx.runQuery(internal.accountNotice.vaultPage, { owner: args.vault_owner, cursor });
      vault.outside += got.outside;
      vault.in_teams_by_others += got.in_teams_by_others;
      ({ cursor, done } = got);
    }
    const { people, left_out } = await everyone(ctx, args);
    const counted: Counted = { everyone: perGroup(people), used: perGroup(people.filter((p) => p.used)), ...left_out };
    await ctx.runMutation(internal.accountNotice.keepCount, { test_list_sum: args.test_list_sum, ...counted });
    return { ...counted, vault };
  },
});

type VaultLabel = { name: string | null; test: boolean; owner: boolean };
type VaultEntry = { workspace: string; saved_by: Id<"users">; kind: string; managed: boolean; created_at: number; readers: { user_id: Id<"users"> | null; reads: number; last: number }[]; more_reads: boolean };

/** Who made each filled Vault entry and who read it, from the audit trail. Reads no value, and returns no entry's name
 *  or id and no address: a person's name goes through publicPersonName, and a workspace is its key. */
export const vaultUsePage = internalQuery({
  args: { owner: v.id("users"), domains: v.array(v.string()), user_ids: v.array(v.string()), cursor: v.union(v.string(), v.null()) },
  handler: async (ctx, args): Promise<{ entries: VaultEntry[]; labels: Record<string, VaultLabel>; cursor: string; done: boolean }> => {
    const found = await ctx.db.query("secrets").paginate({ cursor: args.cursor, numItems: VAULT_USE_PER_PAGE });
    const entries: VaultEntry[] = [];
    const labels: Record<string, VaultLabel> = {};
    const meet = async (id: Id<"users">) => {
      if (labels[id]) return;
      const user = await ctx.db.get(id);
      labels[id] = { name: user && publicPersonName(user), test: !!user && isTest(user, normalAddress(user.email), args), owner: id === args.owner };
    };
    for (const row of found.page) {
      if (row.status !== "ready") continue;
      await meet(row.created_by);
      const events = await ctx.db.query("secret_events").withIndex("by_secret_at", (q) => q.eq("secret_id", row._id)).order("desc").take(EVENTS_PER_ENTRY);
      const readers = new Map<string, VaultEntry["readers"][number]>();
      for (const { kind, actor_user_id, at } of events) {
        if (!READ_KINDS.has(kind)) continue;
        if (actor_user_id) await meet(actor_user_id);
        const reader = readers.get(actor_user_id ?? "") ?? { user_id: actor_user_id ?? null, reads: 0, last: at };
        readers.set(actor_user_id ?? "", { ...reader, reads: reader.reads + 1 });
      }
      entries.push({
        workspace: row.workspace, saved_by: row.created_by, kind: row.kind, managed: !!row.managed_by, created_at: row.created_at,
        readers: [...readers.values()], more_reads: events.length === EVENTS_PER_ENTRY,
      });
    }
    return { entries, labels, cursor: found.continueCursor, done: found.isDone };
  },
});

/** The same, added up per workspace: what each person created there, and what each person read there. */
export const vaultUse = internalAction({
  args: { ...testListArgs, vault_owner: v.id("users") },
  handler: async (ctx, args) => {
    const tests = await testAccounts(args);
    const day = (at: number) => new Date(at).toISOString().slice(0, 10);
    const labels: Record<string, VaultLabel> = {};
    const created = new Map<string, { workspace: string; user_id: string; entries: number; kinds: Record<string, number>; managed: number; read_by_anyone: number; first_created: number; last_created: number }>();
    const read = new Map<string, { workspace: string; user_id: string | null; entries: number; reads: number; last_read: number; more: boolean }>();
    for (let cursor: string | null = null, done = false; !done; ) {
      const got: { entries: VaultEntry[]; labels: Record<string, VaultLabel>; cursor: string; done: boolean } = await ctx.runQuery(internal.accountNotice.vaultUsePage, { owner: args.vault_owner, ...tests, cursor });
      for (const [id, met] of Object.entries(got.labels)) labels[id] = met;
      for (const { workspace, saved_by, kind, managed, created_at, readers, more_reads } of got.entries) {
        const key = `${workspace} ${saved_by}`;
        const c = created.get(key) ?? { workspace, user_id: saved_by, entries: 0, kinds: {}, managed: 0, read_by_anyone: 0, first_created: created_at, last_created: created_at };
        created.set(key, {
          ...c, entries: c.entries + 1, kinds: { ...c.kinds, [kind]: (c.kinds[kind] ?? 0) + 1 }, managed: c.managed + Number(managed), read_by_anyone: c.read_by_anyone + Number(readers.length > 0),
          first_created: Math.min(c.first_created, created_at), last_created: Math.max(c.last_created, created_at),
        });
        for (const { user_id, reads, last } of readers) {
          const r = read.get(`${workspace} ${user_id}`) ?? { workspace, user_id, entries: 0, reads: 0, last_read: last, more: false };
          read.set(`${workspace} ${user_id}`, { ...r, entries: r.entries + 1, reads: r.reads + reads, last_read: Math.max(r.last_read, last), more: r.more || more_reads });
        }
      }
      ({ cursor, done } = got);
    }
    return {
      labels,
      // An entry's date is when it was made or first asked for.
      created: [...created.values()].sort((a, b) => b.entries - a.entries).map((c) => ({ ...c, first_created: day(c.first_created), last_created: day(c.last_created) })),
      // `more`: an entry had more events than are looked at, so the reads are the latest ones only.
      read: [...read.values()].sort((a, b) => b.reads - a.reads).map((r) => ({ ...r, last_read: day(r.last_read) })),
    };
  },
});

const perGroupValidator = v.object({ normal: v.number(), opted_out: v.number(), deleted: v.number(), never_signed_in: v.number() });

export const keepCount = internalMutation({
  args: { test_list_sum: v.string(), everyone: perGroupValidator, used: perGroupValidator, tests: v.number(), no_address: v.number() },
  handler: async (ctx, args): Promise<void> => {
    await ctx.db.insert("account_notice_counts", { ...args, counted_at: Date.now() });
  },
});

/** The latest count, which must have used this list of test accounts. */
async function lastCount(ctx: QueryCtx, test_list_sum: string): Promise<Doc<"account_notice_counts">> {
  const last = await ctx.db.query("account_notice_counts").order("desc").first();
  if (!last) throw new Error("Nothing was counted yet");
  if (last.test_list_sum !== test_list_sum) throw new Error("The list of test accounts is not the one of the count");
  return last;
}

type Outcome = "sent" | "refused" | "unknown";

/** `refused`: Resend answered no, so nothing went out. `unknown`: no answer, so it may have. */
async function mail(to: string, name: string | undefined, text: { subject: string; body: string }, once: string, onAnswer?: (res: Response) => void): Promise<Outcome> {
  let status = 0;
  const transport = resendTransportForBrand(BRAND, process.env.RESEND_API_KEY, async (url, init) => {
    const res = await fetch(url, { ...init, headers: { ...(init?.headers as Record<string, string>), "Idempotency-Key": once } });
    status = res.status;
    onAnswer?.(res);
    return res;
  });
  const body = personalBody(text.body, name);
  const html = `<div style="font-family:sans-serif;font-size:15px;line-height:1.5;white-space:pre-wrap">${escapeHtml(body)}</div>`;
  try {
    await transport.send({ to, subject: text.subject, text: body, html }, { tag: "account-notice" });
    return "sent";
  } catch {
    // The transport's error names the address, so it stops here.
    return status >= 400 && status < 500 ? "refused" : "unknown";
  }
}

const assertPerDay = (per_day: number | undefined) => {
  if (per_day !== undefined && !(Number.isInteger(per_day) && per_day > 0)) throw new Error("per_day is a whole number above 0");
};

const assertCanMail = () => {
  // Without the key the transport skips the mail and warns with the address.
  if (!process.env.RESEND_API_KEY) throw new Error("RESEND_API_KEY is not set");
};

export const claimTest = internalMutation({
  args: { user_id: v.id("users"), sum: v.string(), test_list_sum: v.string() },
  handler: async (ctx, args): Promise<Claimed> => {
    await lastCount(ctx, args.test_list_sum);
    const user = await ctx.db.get(args.user_id);
    if (!user?.email) throw new Error("That account has no address");
    const id = await ctx.db.insert("account_notice_mails", {
      kind: "test", user_id: user._id, address_hash: await sha256Hex(normalAddress(user.email)), sum: args.sum, state: "claimed", updated_at: Date.now(),
    });
    return { id, to: user.email, name: user.name };
  },
});

export const test = internalAction({
  args: { user_id: v.id("users"), ...textArgs, ...testListArgs },
  handler: async (ctx, args): Promise<{ sent: number; daily_quota_header: boolean }> => {
    await assertApprovedText(args);
    await testAccounts(args);
    assertCanMail();
    const claimed: Claimed = await ctx.runMutation(internal.accountNotice.claimTest, { user_id: args.user_id, sum: args.sum, test_list_sum: args.test_list_sum });
    // Resend sends this header on its free plan only, which stops at a number of mails a day.
    let daily_quota_header = false;
    const outcome = await mail(claimed.to, claimed.name, args, claimed.id, (res) => { daily_quota_header = res.headers.has("x-resend-daily-quota"); });
    if (outcome !== "unknown") await ctx.runMutation(internal.accountNotice.settle, { id: claimed.id, state: outcome === "sent" ? "sent" : "failed" });
    return { sent: outcome === "sent" ? 1 : 0, daily_quota_header };
  },
});

export const send = internalAction({
  args: {
    ...textArgs,
    ...testListArgs,
    scope: scopeValidator,
    groups: v.array(groupValidator),
    // The number of recipients in the final yes. More people than this: nothing is sent.
    approved_number: v.number(),
    // At most this many mails in any 24 hours; the rest follow by themselves. Left out: no limit.
    per_day: v.optional(v.number()),
  },
  handler: async (ctx, args): Promise<{ queued: number }> => {
    await assertApprovedText(args);
    assertCanMail();
    if (!args.groups.length) throw new Error("Name at least one group");
    const { people } = await everyone(ctx, args);
    const chosen = people.filter((p) => args.groups.includes(p.group) && (args.scope === "everyone" || p.used));
    if (chosen.length > args.approved_number) throw new Error(`${chosen.length} recipients, above the approved ${args.approved_number}`);
    return await ctx.runMutation(internal.accountNotice.start, {
      subject: args.subject, body: args.body, sum: args.sum,
      test_list_sum: args.test_list_sum, scope: args.scope, groups: args.groups, approved_number: args.approved_number, per_day: args.per_day,
      mails: chosen.map(({ user_ids, address_hash }) => ({ user_ids, address_hash })),
    });
  },
});

async function assertFirstStart(ctx: QueryCtx, kind: Kind): Promise<void> {
  // The mails go with their accounts, so the start has a row of its own. The first send began before there was one.
  const started = await ctx.db.query("account_notice_starts").withIndex("by_kind", (q) => q.eq("kind", kind)).first();
  const earlier = started ?? await ctx.db.query("account_notice_mails").withIndex("by_kind_state", (q) => q.eq("kind", kind)).first();
  if (earlier) throw new Error("The send was started before; see status");
}

async function queueMails(
  ctx: MutationCtx, kind: Kind, { subject, body, sum }: { subject: string; body: string; sum: string },
  { mails, scope, groups, per_day }: { mails: { user_ids: Id<"users">[]; address_hash: string }[]; scope: Scope; groups: Group[]; per_day?: number },
): Promise<{ queued: number }> {
  const tests = await ctx.db.query("account_notice_mails").withIndex("by_kind_state", (q) => q.eq("kind", "test").eq("state", "sent")).collect();
  if (!tests.some((t) => t.sum === sum)) throw new Error("No test copy of this text went out");
  await ctx.db.insert("account_notice_starts", { kind, started_at: Date.now() });
  let queued = 0;
  for (const { user_ids, address_hash } of mails) {
    // An account deleted since the list was read must not come back through its id or its address's hash.
    const [first, ...rest] = await addressHolders(ctx, user_ids, address_hash);
    if (!first) continue;
    queued++;
    await ctx.db.insert("account_notice_mails", {
      kind, user_id: first._id, same_address: rest.map((u) => u._id), address_hash, scope, groups, sum, state: "queued", per_day, pass_no: 1, updated_at: Date.now(),
    });
  }
  await ctx.scheduler.runAfter(0, internal.accountNotice.pass, { subject, body, sum, kind, pass_no: 1 });
  return { queued };
}

export const start = internalMutation({
  args: {
    ...textArgs, test_list_sum: v.string(), scope: scopeValidator, groups: v.array(groupValidator), approved_number: v.number(),
    per_day: v.optional(v.number()),
    mails: v.array(v.object({ user_ids: v.array(v.id("users")), address_hash: v.string() })),
  },
  handler: async (ctx, args): Promise<{ queued: number }> => {
    assertPerDay(args.per_day);
    if (args.mails.length > MAX_MAILS) throw new Error(`More than ${MAX_MAILS} mails`);
    await assertFirstStart(ctx, "send");
    const counted = (await lastCount(ctx, args.test_list_sum))[args.scope];
    const number = GROUPS.filter((g) => args.groups.includes(g)).reduce((sum, g) => sum + counted[g], 0);
    if (args.approved_number > number) throw new Error(`The approved ${args.approved_number} is above the ${number} counted`);
    return await queueMails(ctx, "send", args, args);
  },
});

/** One mail to each address of these accounts. The final yes was for this list, so more or fewer addresses, or an
 *  account without one, sends nothing. An opt-out does not count, as in the first send; an account without a sign-in gets none. */
export const sendNamed = internalMutation({
  args: { ...textArgs, user_ids: v.array(v.id("users")), approved_number: v.number() },
  handler: async (ctx, args): Promise<{ queued: number }> => {
    await assertApprovedText(args);
    assertCanMail();
    await assertFirstStart(ctx, "named");
    const listed: Listed[] = [];
    for (const id of new Set(args.user_ids)) {
      const user = await ctx.db.get(id);
      if (!user?.email) throw new Error("A named account is gone or has no address");
      listed.push({ user_ids: [id], address_hash: await sha256Hex(normalAddress(user.email)), group: await groupOf(ctx, user, await hasSynced(ctx, id)), used: true });
    }
    const mails = onePerAddress(listed);
    if (mails.length !== args.approved_number) throw new Error(`${mails.length} addresses, not the approved ${args.approved_number}`);
    return await queueMails(ctx, "named", args, { scope: "everyone", groups: ["normal", "opted_out"], mails });
  },
});

/** Takes the next mail off the queue before it is sent, so a pass that dies never sends it again. */
export const claimNext = internalMutation({
  args: { ...kindArgs, pass_no: v.number() },
  handler: async (ctx, args): Promise<Claimed | { wait_ms: number } | "skipped" | null> => {
    const kind = args.kind ?? "send";
    const next = await ctx.db.query("account_notice_mails").withIndex("by_kind_state", (q) => q.eq("kind", kind).eq("state", "queued")).first();
    // A resume hands the queue to a new pass, and the one before it ends here.
    if (!next || next.pass_no !== args.pass_no) return null;
    // The day's mails are counted by their times alone, so deleting an account gives none of the day back.
    const since = Date.now() - DAY_MS;
    const slots = await ctx.db.query("account_notice_slots").withIndex("by_taken").collect();
    for (const slot of slots) if (slot.taken_at <= since) await ctx.db.delete(slot._id);
    const taken = slots.filter((slot) => slot.taken_at > since);
    if (next.per_day !== undefined && taken.length >= next.per_day) {
      // Enough of the day's mails must be a day old before the next one goes.
      return { wait_ms: taken[taken.length - next.per_day].taken_at - since + 1000 };
    }
    // The list can be days old: read again who holds the address, which group they are in and whether the scope covers them.
    let claimed: Claimed | null = null;
    let covered = next.scope === "everyone";
    const now = new Set<Group>();
    for (const user of await addressHolders(ctx, [next.user_id, ...(next.same_address ?? [])], next.address_hash)) {
      const synced = await hasSynced(ctx, user._id);
      claimed ??= { id: next._id, to: user.email!, name: user.name };
      covered ||= next.scope === "used" && (await hasUsed(ctx, user, synced));
      now.add(await groupOf(ctx, user, synced));
    }
    const group = GROUPS.find((g) => now.has(g));
    if (!claimed || !covered || !group || !next.groups?.includes(group)) {
      await ctx.db.patch(next._id, { state: "changed", updated_at: Date.now() });
      return "skipped";
    }
    await ctx.db.patch(next._id, { state: "claimed", updated_at: Date.now() });
    if (kind === "send") await ctx.db.insert("account_notice_slots", { taken_at: Date.now() });
    return claimed;
  },
});

export const settle = internalMutation({
  args: { id: v.id("account_notice_mails"), state: v.union(v.literal("sent"), v.literal("failed")) },
  handler: async (ctx, args): Promise<void> => {
    // Gone when the person deleted their account while their mail was on its way.
    if (await ctx.db.get(args.id)) await ctx.db.patch(args.id, { state: args.state, updated_at: Date.now() });
  },
});

export const pass = internalAction({
  args: { ...textArgs, ...kindArgs, pass_no: v.number() },
  handler: async (ctx, args): Promise<void> => {
    await assertApprovedText(args);
    assertCanMail();
    let failures = 0;
    for (let i = 0; i < MAILS_PER_PASS; i++) {
      const next: Claimed | { wait_ms: number } | "skipped" | null = await ctx.runMutation(internal.accountNotice.claimNext, { kind: args.kind, pass_no: args.pass_no });
      if (!next) return;
      if (next === "skipped") continue;
      if ("wait_ms" in next) {
        await ctx.scheduler.runAfter(next.wait_ms, internal.accountNotice.pass, args);
        return;
      }
      const outcome = await mail(next.to, next.name, args, next.id);
      // An unknown outcome stays "claimed" and is never sent again by itself.
      if (outcome !== "unknown") await ctx.runMutation(internal.accountNotice.settle, { id: next.id, state: outcome === "sent" ? "sent" : "failed" });
      failures = outcome === "sent" ? 0 : failures + 1;
      if (failures >= MAX_FAILURES_IN_A_ROW) {
        console.error(`[accountNotice] stopped after ${failures} failures in a row`);
        return;
      }
      await new Promise((done) => setTimeout(done, PAUSE_MS));
    }
    await ctx.scheduler.runAfter(0, internal.accountNotice.pass, args);
  },
});

export const status = internalQuery({
  args: kindArgs,
  handler: async (ctx, args): Promise<Status> => {
    const rows = await ctx.db.query("account_notice_mails").withIndex("by_kind_state", (q) => q.eq("kind", args.kind ?? "send")).collect();
    const out: Status = { queued: 0, claimed: 0, sent: 0, failed: 0, stopped: 0, changed: 0, total: rows.length };
    for (const row of rows) out[row.state]++;
    return out;
  },
});

/** Halts the send: every waiting mail becomes "stopped", so a running pass finds nothing more. One already handed over still goes. */
export const stop = internalMutation({
  args: kindArgs,
  handler: async (ctx, args): Promise<{ stopped: number }> => {
    const rows = await ctx.db.query("account_notice_mails").withIndex("by_kind_state", (q) => q.eq("kind", args.kind ?? "send").eq("state", "queued")).collect();
    for (const row of rows) await ctx.db.patch(row._id, { state: "stopped", updated_at: Date.now() });
    return { stopped: rows.length };
  },
});

/** Queues the stopped and the refused mails again and carries on, with this daily limit or none. One pass at a time: the new one takes over. */
export const resume = internalMutation({
  args: { ...textArgs, ...kindArgs, per_day: v.optional(v.number()) },
  handler: async (ctx, args): Promise<{ queued: number }> => {
    const rows = await ctx.db.query("account_notice_mails").withIndex("by_kind_state", (q) => q.eq("kind", args.kind ?? "send")).collect();
    if (!rows.length) throw new Error("Nothing was started");
    if (rows.some((r) => r.sum !== args.sum)) throw new Error("The text is not the one the send started with");
    assertPerDay(args.per_day);
    if (args.kind === "named" && args.per_day !== undefined) throw new Error("The mail to named accounts has no daily limit");
    const waiting = rows.filter((r) => r.state === "queued" || r.state === "failed" || r.state === "stopped");
    const pass_no = Math.max(...rows.map((r) => r.pass_no ?? 0)) + 1;
    for (const row of waiting) await ctx.db.patch(row._id, { state: "queued", per_day: args.per_day, pass_no, updated_at: Date.now() });
    await ctx.scheduler.runAfter(0, internal.accountNotice.pass, { subject: args.subject, body: args.body, sum: args.sum, kind: args.kind, pass_no });
    return { queued: waiting.length };
  },
});
