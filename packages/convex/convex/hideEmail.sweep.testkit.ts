// The sweep for #602: fill every table with rows that point at a person who hides her address, run every public
// query as a teammate, a former teammate, a stranger and a signed-out visitor, and every public mutation as the
// teammate and as the hider herself, then look for the address in full or its part before the @ in what came
// back, in every stored row and in every scheduled job's arguments. A testkit (two dots), so the Convex bundler
// does not deploy it.
//
// The fill is made from the schema, not by hand, so a table or a function added later is swept without anyone
// remembering to list it. Rows with every user field pointing at the hider put her in every place a query could
// name her: author, owner, assignee, member, creator, roster.
import { makeFunctionReference } from "convex/server";
import { api } from "./_generated/api";
import schema from "./schema";
import { hideWorld, MIA } from "./hideEmail.testkit";
import { seedOldText } from "./hideEmail.oldText.testkit";
import { allModules } from "./testModules.testkit";

/** The marker: the address in full and the part before the @, in any case. */
export const MARKER = /mia\.cole/i;
const FEATURES = ["calls", "org", "chat", "transcripts", "line", "billing", "artifacts", "mcp"];
const now = Date.now();

type Kind = { kind: string; [k: string]: any };
const kindOf = (v: unknown): any => (v as Kind | undefined)?.kind;

export type Viewer = "teammate" | "former" | "stranger" | "anon" | "hider";
export const QUERY_VIEWERS: Viewer[] = ["teammate", "former", "stranger", "anon", "hider"];
export const MUTATION_VIEWERS: Viewer[] = ["hider", "teammate"];

/** Where her shared login stands when the teammate reads: the share alive and the copy on his machine, the share gone
 *  with the copy still there, the share gone and the copy removed, or the share alive and the copy gone. */
export type PoolState = "shared" | "unshared" | "removed" | "copyGone";

export async function sweepWorld(opts: { hide?: boolean; coOwner?: boolean; viaSetting?: boolean; pool?: PoolState; order?: "asc" | "desc" | number } = {}) {
  const pool = opts.pool ?? "shared";
  const w = await hideWorld(opts.hide !== false);
  // The name hiding replaced is kept on her row and spells her address: no answer carries it, hers included.
  if (opts.hide !== false) await w.t.run((ctx: any) => ctx.db.patch(w.mia, { hidden_name: { kept: "mia.cole", written: "Teammate" } }));
  // Sign-in fills the display name with the address for some accounts: she turns the setting on through the real mutation,
  // which replaces a name that is her address (lib/personNaming.settleName).
  if (opts.viaSetting) {
    await w.t.run((ctx: any) => ctx.db.patch(w.mia, { name: MIA, hide_email: undefined }));
    await w.as(w.mia).mutation(api.users.updatePrivacySettings, { hide_email: true });
  }
  // The people who are told hold a push token, so a notification that pushes writes a row to the outbox (read by the relay).
  await w.t.run(async (ctx: any) => { for (const u of [w.max, w.ada, w.cat, w.out]) await ctx.db.patch(u, { push_token: `ExponentPushToken[sweep-${String(u).slice(-6)}]`, notifications_enabled: true }); });
  const ids: Record<string, any> = { users: w.mia, teams: w.team };
  const ws = `team:${w.team}`;
  // Whose rows are being made: the hider's first (every field that names a person names her), then the viewer's own,
  // so what a person reads about their own machines and sessions is swept with her address and her profile name in it.
  let owner: any = w.mia;
  const LOCAL = /^(cc_account|codex_account|claude_profile|codex_profile|opencode_profile|profile|account|account_label)$/;
  // Who used a team's own product, as that product reported them (a replay, an error's sample): a visitor of theirs, not a
  // codecast account, so the setting says nothing about them and they hold an outside person's address.
  const VISITORS = new Set(["replays", "event_samples"]);
  const STOP_NOTE = /^(workflow_runs\.fail_reason|tasks\.execution_concerns|session_decisions\.withdrawn_reason|deploys\.note)$/;
  const stringFor = (k: string, table: string) =>
    k === "workspace" || new RegExp("scope_key|access_" + "key").test(k) ? ws
      : /^(share_token|token)$/.test(k) ? `tok-0001-aaaa-bbbb-${table}`
      : k === "slug" ? "slug1" : k === "owner_key" ? "ok1" : k === "short_id" ? "xx-1"
      : k === "room_key" ? ws
      : /user_id|actor_id|author_id|assignee|created_by/.test(k) ? String(owner)
      : STOP_NOTE.test(`${table}.${k}`) && owner === w.mia ? `Cancelled by user (${MIA})` // a run she stopped before she hid her address, and what kept the same words
      : LOCAL.test(k) && table ? (owner === w.mia ? "mia.cole" : "own-profile") // a profile or account named after the part before the @, which is what a machine makes of a login
      : /color/.test(k) ? "#fff"
      : /email/.test(k) ? (table && !VISITORS.has(table) ? (owner === w.mia ? MIA : "max.viewer@example.dev") : "nobody@none.dev") // every stored address field holds the hider's, so an answer that returns one is found; an argument is only an address somebody typed
      : k === "doc_id" ? `compose:${ids.conversations ?? "x"}` : "x";
  const synth = (val: Kind | undefined, k: string, table: string, depth = 0): any => {
    switch (kindOf(val)) {
      case "string": return stringFor(k, table);
      case "float64": return /_at$|time|seen|heartbeat/.test(k) ? now : 1;
      case "int64": return 1n;
      case "boolean": return !/private|hidden|deleted|archived|is_bot|dismissed/.test(k);
      case "null": return null;
      case "literal": return val!.value;
      case "id": return val!.tableName === "users" ? owner : ids[val!.tableName];
      case "array": { if (depth > 4) return []; const e = synth(val!.element, k, table, depth + 1); return e === undefined ? [] : [e]; }
      case "record": return {};
      case "object": {
        const o: any = {};
        for (const [f, x] of Object.entries<any>(val!.fields)) { const r = synth(x, f, table, depth + 1); if (r !== undefined) o[f] = r; }
        return o;
      }
      case "union": {
        for (const m of val!.members as Kind[]) { if (kindOf(m) === "null") continue; const r = synth(m, k, table, depth + 1); if (r !== undefined) return r; }
        return (val!.members as Kind[]).some((m) => kindOf(m) === "null") ? null : undefined;
      }
      case "any": return "x";
    }
    return undefined;
  };
  const SKIP_OPTIONAL = /deleted|archived|killed|dismissed|revoked|removed|expires|hidden|canceled|cancelled|resolved_at|ended_at|parent|merged|superseded|temporary|closed|storage|released|fork/;
  const KEEP_MINIMAL = /^(user_id|team_id|workspace|author|assignee|owner|created_by|actor|share_token|short_id|status|conversation_id)/;
  const tables = schema.tables as Record<string, { validator: { fields: Record<string, any> } }>;
  const rowFor = (table: string, minimal: boolean) => {
    const o: any = {};
    for (const [k, x] of Object.entries<any>(tables[table].validator.fields)) {
      const optional = x.isOptional === "optional";
      if (optional && minimal && !KEEP_MINIMAL.test(k)) continue;
      if (optional && SKIP_OPTIONAL.test(k)) continue;
      const r = synth(x, k, table); if (r !== undefined) o[k] = r;
    }
    if (table === "conversations") Object.assign(o, { is_private: false, team_visibility: "full", user_id: owner, team_id: w.team, status: "active", updated_at: now, message_count: 3, title: "x", session_id: "sx" });
    return o;
  };
  await w.t.run((ctx: any) => ctx.db.patch(w.team, { features: Object.fromEntries(FEATURES.map((k) => [k, true])) }));
  // Dependents come after what they point at, and a table that failed once gets two more passes.
  const order = ["conversations", "messages", "tasks", "docs", "plans", "projects", ...Object.keys(tables)];
  const SKIP = (t: string) => t.startsWith("auth") || t === "users" || t === "team_memberships" || t === "api_tokens";
  for (let pass = 0; pass < 3; pass++) for (const t of order) {
    if (ids[t] || !tables[t] || SKIP(t)) continue;
    for (const minimal of [false, true]) {
      try { const r = rowFor(t, minimal); ids[t] = await w.t.run((ctx: any) => ctx.db.insert(t, r)); break; } catch { /* a later pass or the minimal row */ }
    }
  }
  const filled = Object.keys(ids).length;
  // The viewer's own rows: a second row of every table that filled, owned by the teammate who asks.
  owner = w.max;
  for (const t of order) {
    if (!ids[t] || !tables[t] || SKIP(t)) continue;
    for (const minimal of [false, true]) {
      try { const r = rowFor(t, minimal); await w.t.run((ctx: any) => ctx.db.insert(t, r)); break; } catch { /* the minimal row */ }
    }
  }
  owner = w.mia;
  // Text written before she hid her address: a task comment, a project update (and a comment on it) and the lines of a plan,
  // each under her full address, the part before the @ and a name she chose (hideEmail.oldText.testkit).
  await seedOldText(w, ids);
  // A pooled copy of her account on the teammate's machine, under the profile name a machine derives from her login,
  // with the decision and the session that name it, and her own machine holding the account as `mia.cole`.
  await w.t.run(async (ctx: any) => {
    const share = await ctx.db.insert("account_shares", { user_id: w.mia, provider: "claude", email: MIA, holder_device_id: "mia-mac", team_id: w.team, shared_at: 1 });
    const host = await ctx.db.insert("team_hosts", { team_id: w.team, name: "Box", host_key: "hk", admin_user_id: w.ada, admin_device_id: "ada-box", admin_linux_user: "ada", platform: "linux", created_at: 1 });
    await ctx.db.insert("team_host_members", { host_id: host, user_id: w.max, linux_user: "max", device_id: "max-box", status: "ready", requested_at: 1 });
    const usage = { fetched_at: now, session: { percent: 10, resets_at: now + 3_600_000 } };
    const hasCopy = pool === "shared" || pool === "unshared";
    const decision = { kind: "propose", at: now, target_name: "pool-mia.cole", target_email: MIA, from_email: MIA, parked_count: 1 };
    await ctx.db.insert("devices", { user_id: w.max, device_id: "max-box", last_seen: now, provider_key_pubkey: "pk", cc_recovery_ask: true,
      cc_accounts: { active_email: hasCopy ? MIA : "max.viewer@example.dev", active_since: now - 1000, profiles: hasCopy ? [{ name: "pool-mia.cole", email: MIA, pool_share_id: String(share), token: { expires_at: now + 1e9 }, usage }] : [] },
      cc_auto_switch_state: { last_action: `switch:pool-mia.cole`, last_action_at: now, last_decision: decision } });
    await ctx.db.insert("devices", { user_id: w.mia, device_id: "mia-mac", last_seen: now, cc_accounts: { active_email: MIA, profiles: [{ name: "mia.cole", email: MIA, token: { expires_at: now + 1e9 }, usage }] } });
    if (hasCopy) await ctx.db.insert("account_pool_copies", { share_id: share, user_id: w.max, device_id: "max-box", sealed: { provider: "claude", epk: "e", iv: "i", ct: "c" }, token_stored_at: now, pubkey: "pk", sealed_at: 1 });
    // What the machine said back about the copy, and the session pinned to it.
    await ctx.db.insert("daemon_commands", { user_id: w.max, command: "switch_account", request_id: "req-sweep", args: "{}", created_at: now, executed_at: now,
      result: JSON.stringify({ removed: "pool-mia.cole", login: MIA }), error: `could not use pool-mia.cole (${MIA})` });
    await ctx.db.insert("conversations", { user_id: w.max, team_id: w.team, session_id: "s-pool", short_id: "poolsess", started_at: 1, updated_at: now, message_count: 1, is_private: false, team_visibility: "full", status: "active",
      agent_type: "claude_code", cc_account: "pool-mia.cole", cc_account_model_pin: { profile: "pool-mia.cole", tried: [{ profile: "pool-mia.cole", at: 1 }] }, workspace: `team:${w.team}` } as any);
    if (pool === "unshared" || pool === "removed") await ctx.db.delete(share);
  });
  const seeded = await markerCounts(w.t); // what the fill itself put there: only more than this was stored by a function
  const former = await w.t.run((ctx: any) => ctx.db.insert("users", { name: "Former", email: "former.mate@example.dev", team_id: w.team }));
  const people: Record<Viewer, any> = { teammate: w.max, former, stranger: w.out, anon: null, hider: w.mia };
  const tokens: Partial<Record<Viewer, string>> = {};
  for (const v of ["teammate", "former", "stranger", "hider"] as Viewer[]) {
    const r: any = await w.as(people[v]).mutation(api.apiTokens.createToken, { name: "t" }).catch((e: any) => String(e));
    tokens[v] = typeof r === "string" ? r : r.token ?? r.api_token;
  }
  if (opts.coOwner) await w.t.run((ctx: any) => ctx.db.insert("session_owners", { conversation_id: ids.conversations, user_id: w.max, added_by: w.mia, added_at: now, created_at: now }));
  const caller = (v: Viewer) => (v === "anon" ? w.t : w.as(people[v]));

  // What a function takes: required arguments, plus (second form) the ids and filters an optional one narrows by.
  const toKind = (j: any): Kind => {
    switch (j.type) {
      case "string": return { kind: "string" };
      case "number": return { kind: "float64" };
      case "bigint": return { kind: "int64" };
      case "boolean": return { kind: "boolean" };
      case "null": return { kind: "null" };
      case "literal": return { kind: "literal", value: j.value };
      case "id": return { kind: "id", tableName: j.tableName };
      case "array": return { kind: "array", element: toKind(j.value) };
      case "union": return { kind: "union", members: j.value.map(toKind) };
      case "object": return { kind: "object", fields: Object.fromEntries(Object.entries<any>(j.value).filter(([, x]) => !x.optional).map(([k, x]) => [k, toKind(x.fieldType)])) };
      default: return { kind: "any" };
    }
  };
  // A choice between fixed words (`workspace`: personal, team or all) is called with each of them: `pick` is which.
  const wordsOf = (k: Kind): string[] => (kindOf(k) === "union" && (k.members as Kind[]).every((m) => kindOf(m) === "literal") ? (k.members as Kind[]).map((m) => m.value) : []);
  const choices = (fn: any): number => Math.max(1, ...Object.values<any>(JSON.parse(fn.exportArgs()).value ?? {}).map((x) => (x?.fieldType ? wordsOf(toKind(x.fieldType)).length : 0)));
  const argsFor = (fn: any, who: Viewer, withOptional: boolean, pick = 0) => {
    const parsed = JSON.parse(fn.exportArgs());
    const a: any = {};
    for (const [k, x] of Object.entries<any>(parsed.type === "object" ? parsed.value : {})) {
      if (k === "api_token") { if (who !== "anon" && (!x.optional || withOptional)) a[k] = tokens[who] ?? "bad"; continue; }
      if (x.optional && !(withOptional && /team|user|conversation|task|doc|plan|project|_id$|^id$|short_id|slug|workspace|scope|limit/.test(k))) continue;
      const words = wordsOf(toKind(x.fieldType));
      let r = words.length ? words[pick % words.length] : synth(toKind(x.fieldType), k, "");
      if (r === "x" && /conversation|session|ref|id$/.test(k)) r = /task/.test(k) ? "xx-1" : String(ids.conversations);
      if (typeof r === "number" && /limit|count/.test(k)) r = 20;
      if (k === "cursor") r = null;
      if (k === "paginationOpts") r = { numItems: 20, cursor: null };
      if (r !== undefined) a[k] = r;
    }
    return a;
  };
  // Which module a call reaches first changes what the world holds when the next one runs, so the order is part of the test:
  // sorted by path (the glob's own order is the file system's), or the reverse, or a seeded shuffle.
  const ordered = (m: (readonly [string, Record<string, any>])[]) => {
    const asc = [...m].sort((x, y) => (x[0] < y[0] ? -1 : 1));
    if (opts.order === undefined || opts.order === "asc") return asc;
    if (opts.order === "desc") return asc.reverse();
    let seed = opts.order;
    const rand = () => ((seed = (seed * 1664525 + 1013904223) >>> 0) / 2 ** 32);
    return asc.map((x) => [rand(), x] as const).sort((x, y) => x[0] - y[0]).map((x) => x[1]);
  };
  const modules = async () => ordered((await Promise.all(Object.entries(allModules)
    .filter(([p]) => !/_generated/.test(p))
    .map(async ([p, load]) => [p.replace(/^\.\//, "").replace(/\.[jt]s$/, ""), await load().catch(() => null)] as const)))
    .filter((m): m is readonly [string, Record<string, any>] => !!m[1]));
  // The share links the fill made: one token per table that has one. A function that takes a token is called with each of
  // them as well, so a public share of every kind is read by whoever asks (the anonymous reader first among them).
  const shareTokens: string[] = await w.t.run(async (ctx: any) => {
    const out = new Set<string>();
    for (const table of Object.keys(schema.tables)) for (const d of await ctx.db.query(table).collect()) for (const f of ["share_token", "token"]) if (typeof d[f] === "string" && d[f].startsWith("tok-0001-")) out.add(d[f]);
    return [...out];
  });
  await w.t.run((ctx: any) => ctx.db.patch(w.mia, { username: "mia-c", public_profile_enabled: true }));
  return { w, ids, filled, seeded, tables: Object.keys(tables).length, people, caller, argsFor, choices, modules, shareTokens };
}

/** Where the marker sits in a value, as `path=text`. */
export function markerPaths(x: unknown, path = "", out: string[] = []): string[] {
  if (typeof x === "string") { if (MARKER.test(x)) out.push(`${path}=${x.slice(0, 80)}`); }
  else if (x && typeof x === "object") for (const [k, v] of Object.entries(x)) markerPaths(v, `${path}.${k}`, out);
  return out;
}

export type SweepResult = {
  /** The public functions of that kind, the calls made, the calls that answered, and the answers that held something. */
  functions: number; calls: number; answered: number; nonEmpty: number;
  /** Functions no call of which answered, and functions that only ever answered with nothing. */
  neverAnswered: string[]; alwaysEmpty: string[];
  /** `module:function` to what held the marker, with who asked. */
  leaks: Map<string, string>;
};

async function run(sw: Awaited<ReturnType<typeof sweepWorld>>, kind: "query" | "mutation", viewers: Viewer[], skip?: RegExp): Promise<SweepResult> {
  const res: SweepResult = { functions: 0, calls: 0, answered: 0, nonEmpty: 0, neverAnswered: [], alwaysEmpty: [], leaks: new Map() };
  for (const [path, mod] of await sw.modules()) for (const [name, fn] of Object.entries<any>(mod)) {
    if (kind === "query" ? !fn?.isQuery : !fn?.isMutation) continue;
    if (!fn.isPublic || skip?.test(name)) continue;
    const key = `${path}:${name}`;
    const ref = makeFunctionReference<typeof kind>(key) as any;
    res.functions++;
    let answered = 0, nonEmpty = 0;
    const taken = Object.keys(JSON.parse(fn.exportArgs()).value ?? {});
    const tokenArg = kind === "query" ? taken.find((k) => k === "share_token" || k === "token") : undefined;
    const attempts: Array<[Viewer, boolean, Record<string, string>, number?]> = [];
    for (const who of viewers) for (const withOptional of [false, true]) attempts.push([who, withOptional, {}]);
    if (kind === "query") for (let pick = 1; pick < sw.choices(fn); pick++) for (const who of viewers) attempts.push([who, true, {}, pick]);
    if (tokenArg) for (const who of viewers) for (const tok of sw.shareTokens) attempts.push([who, false, { [tokenArg]: tok }]);
    if (kind === "query" && taken.includes("username")) for (const who of viewers) attempts.push([who, false, { username: "mia-c" }]);
    for (const [who, withOptional, extra, pick] of attempts) {
      res.calls++;
      try {
        const c = sw.caller(who);
        const a = { ...sw.argsFor(fn, who, withOptional, pick), ...extra };
        const r = await (kind === "query" ? c.query(ref, a) : c.mutation(ref, a));
        answered++; res.answered++;
        if (r && JSON.stringify(r).length > 60) { nonEmpty++; res.nonEmpty++; }
        // What the hider is told about herself is hers to read, but never the name hiding replaced (hidden_name).
        const hit = who === "hider" ? markerPaths(r).filter((p) => /hidden_name|kept/.test(p)) : markerPaths(r);
        if (hit.length && !res.leaks.has(key)) res.leaks.set(key, `${who}: ${[...new Set(hit)].slice(0, 12).join(" | ")}`);
      } catch (e: any) {
        if (MARKER.test(String(e?.message)) && who !== "hider" && !res.leaks.has(key)) res.leaks.set(key, `${who}: error text ${String(e.message).slice(0, 160)}`);
      }
    }
    if (answered === 0) res.neverAnswered.push(key); else if (nonEmpty === 0) res.alwaysEmpty.push(key);
  }
  return res;
}

export const sweepQueries = (sw: Awaited<ReturnType<typeof sweepWorld>>) => run(sw, "query", QUERY_VIEWERS);

/** Mutations that end the caller's own account or sign them out would end the sweep, so they are left out and counted. */
export const MUTATIONS_LEFT_OUT = /signOut|deleteAccount|leaveTeam|removeMember|deleteTeam|updateProfile|setHideEmail|revoke/i;
export const sweepMutations = (sw: Awaited<ReturnType<typeof sweepWorld>>) => run(sw, "mutation", MUTATION_VIEWERS, MUTATIONS_LEFT_OUT);

/** How many times each stored value and each scheduled job's argument holds the marker, `table.path=text` or `JOB name.path=text`. */
async function markerCounts(t: { run: (f: (ctx: any) => Promise<any>) => Promise<any> }): Promise<Map<string, number>> {
  return t.run(async (ctx: any) => {
    const out = new Map<string, number>();
    const add = (k: string) => out.set(k, (out.get(k) ?? 0) + 1);
    for (const table of Object.keys(schema.tables)) {
      if (table === "users" || table.startsWith("auth")) continue;
      for (const d of await ctx.db.query(table).collect()) for (const h of markerPaths(d)) add(table + h);
    }
    for (const j of await ctx.db.system.query("_scheduled_functions").collect()) for (const h of markerPaths(j.args)) add(`JOB ${j.name}${h}`);
    return [...out]; // a plain array: a Map cannot leave `t.run`
  }).then((entries: [string, number][]) => new Map(entries));
}

/** The stored values and scheduled job arguments that hold the marker beyond what the fill put there, `table.path=text`
 *  or `JOB name.path=text`: a row a function wrote, or a job it scheduled. */
export async function storedMarkers(sw: Awaited<ReturnType<typeof sweepWorld>>): Promise<string[]> {
  const now = await markerCounts(sw.w.t);
  return [...now].filter(([k, n]) => n > (sw.seeded.get(k) ?? 0)).map(([k]) => k);
}
