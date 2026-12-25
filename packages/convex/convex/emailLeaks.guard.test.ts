// ANOTHER PERSON'S EMAIL REACHES A CLIENT ONLY THROUGH lib/personNaming.ts.
//
// A person can hide their email (users.hide_email). The setting holds only if no
// function hands out someone else's address except through `emailFor` and
// `personNameFor`, which are the one place that reads the setting. This guard
// (emailLeaks.scan.testkit.ts) reads the TypeScript syntax of this folder and finds every
// place a function:
//   - reads an address: `.email` off anything (`user!.email`, `row.email`,
//     `member.user.email`, `(await ctx.db.get(id))?.email`, `byId.get(id)?.email`,
//     `x ? x.email : null`, `{ email: m.email }` in a map), `["email"]`,
//     `alternate_emails`, or a stored copy such as `.author_email`
//   - destructures one: `const { email } = user`
//   - calls a function of packages/shared that does either itself (`memberHandle(user)`, whose handle is the part before
//     the @ for a person with no GitHub username), by its name, through a namespace or as a callback (`rows.map(f)`).
//     That file is never scanned, so the call is counted as the read, whatever is handed to it
//   - spreads a users row (`{ ...user }`, `[...users]`), rests one
//     (`const { password, ...rest } = user`) or copies one with `Object.assign`,
//     `structuredClone` or `JSON.stringify`
//   - is a public query, mutation or action whose return type holds a users row,
//     directly or in a list or an object (`return await ctx.db.get(id)`)
//   - does any of that in packages/shared, where the helpers that take a users row live (keys `shared/<path>`)
// What a users row is comes from the table behind an id, never from the name of a
// variable: the validators (`v.id("users")` in the args), the schema (a field such
// as `m.user_id` is a users id in every table that has it), a type (`Id<"users">`,
// `Doc<"users">`) and a helper's own return. Whatever it could not work out is
// flagged as `unresolved`, not passed. That covers an id it cannot trace, a `handler:`
// that is not a function written in place or named in the same file, an `args:` it cannot
// read (`args: sharedArgs`, a spread of one), a `.then(named)` and a query held where its
// table cannot be found. A variable counts as holding a row when anything is put in it: an
// assignment (`=`, `??=`, `||=`, `&&=`), a `push`, `unshift`, `add`, `set` or `splice`, or
// `new Map(...)` and `new Set(...)`. The two-argument `ctx.db.get("users", id)` is read by its
// table name, and a `v.union` of ids keeps every table in it.
// Every function with such a hit must be on ALLOWED (emailLeaks.allowlist.testkit.ts)
// with the exact count and a reason, so a new read fails here until it goes through
// the helper or is argued onto the list, and a second read in a listed function
// fails too. A read that went away fails as well, so the list only shrinks. The
// entries marked `next` were what the labels part of #602 still had to move: there are none now.
//
// What it follows, beyond a plain read: a users row handed to a call is followed into a function of the tree
// (a local helper, a function declared inside the handler, a named loader or mapper, an import, a namespace
// import, a re-export) and what that function hands back is a row too. A row, a list of rows or an object or
// array spelled out here that holds one, passed to a call or used as its receiver, is `unresolved` unless the
// call is followed, is a method it models, is one of the harmless calls (a conversion, a log, the naming helper,
// a Map or a Set, a query builder, a string method, `ctx.runQuery(api.x, ...)` and `ctx.scheduler.runAfter(0,
// internal.x, ...)`) or declares its parameter as a users row, in which case its own scan sees what it does.
//
// What it cannot see. Every shape below was written as a probe and stays silent (one test in this file pins
// them). It is what is known today, not a proof that nothing else is silent:
//   - an address read through a computed key off something it does not know to be a row (`other["em" + "ail"]`).
//     A literal `["email"]` is a read, and a computed key on a known row is reported as the row.
//   - an object that holds a row and is passed whole to a call (`makeThing(scope)`) or is the receiver of one
//     (`scope.save()`). Only a row, a list of rows and a literal that is spelled out at the call count.
//   - a row picked out of a holder by a function of the tree (`const pick = (s) => s.who; pick(scope)`).
//   - a row passed to a function whose parameter is typed `any`, which then stores it somewhere the scan does not
//     trace (a variable declared outside the function, `sink.push(u)`). A return or a spread of it is reported.
//   - a row pushed into a variable declared outside the function and not defined by it (`declare const sink`).
//   - a row copied through more than twelve variables in a row (`const a1 = a0; const a2 = a1; ...`, probed with
//     sixteen). The scan stops following at that depth and says nothing. Six are followed.
//   - what a function called where it is written returns (`(async () => await ctx.db.get(id))()`).
//   - a row pushed into a list that is not a name (`(groups[key] ??= []).push(u)`).
//   - what a helper from an npm package hands back (`asyncMap(ids, (id) => ctx.db.get(id))` of convex-helpers), and what
//     one reads off a value the scan does not know to be a row. Only this folder and packages/shared are read.
//   - a row got through `Array.fromAsync(ids, (id) => ctx.db.get(id))`: only `Promise.all` and `allSettled` are followed.
//   - a row picked apart by a function of the tree through a key held in a variable (`pick(u, ["email"])` with
//     `o[k]` inside): the call is followed, the computed key is not read as an address.
//   - an internal function (`internalQuery`, `internalMutation`, `internalAction`) that returns a users row: only a public
//     function's return is a leak here, and what an internal function hands to a caller is read where the caller uses it.
//   - a table whose rows hold an address in a field of their own, read and returned whole: `devices` (`cc_accounts`),
//     `account_shares`, `commits`, `replays` and `artifact_comments` (`author_email`). Only a users row and a literal
//     `.email`-like field read by name are found, so a whole row of these tables is not. The sweep
//     (hideEmail.sweep.test.ts) seeds their address fields and reads every public query's answer for them.
//   - a function registered through an object (`b.query({ ... })`): only a `query`, `mutation` or `action` called by
//     its name is a public function here.
//   - an id of a table the scan cannot tell because the argument is `v.any()`. A row got with it is only
//     "maybe a row", and a maybe-row handed to a call is not reported.
//   - a row passed in the args of `ctx.runMutation`, `ctx.runQuery` or `ctx.runAction` and `ctx.scheduler.runAfter`
//     with an `api.` or `internal.` reference. The callee is another registered function and is scanned on its
//     own, but what the caller puts in its args is not followed there.
// Reported where it should not be, and so listed as `other`: narrowing it does not understand (`"error" in
// access` leaves `access` a maybe-row), and a field name the schema gives a users id in one table and the code
// uses for another table's id (`args.fork.from`).
// It runs no type checker, because a program over this folder takes two minutes and 6 GB. The price is
// over-reporting: a shape it cannot follow is reported as `unresolved` and listed, it is never passed, except for
// the shapes above. Each entry on the list says whether its function was read in full or judged from the flagged
// lines.
import { expect, test } from "bun:test";
import { ALLOWED, type Allowed } from "./emailLeaks.allowlist.testkit";
import { scan, type Hit, type HitKind } from "./emailLeaks.scan.testkit";

const HEAD = 'import { query, mutation, action, internalQuery } from "./_generated/server";\nimport { v } from "convex/values";\nimport type { Id, Doc } from "./_generated/dataModel";\n';
/** A probe module: one function and its body, written the way a real one is. */
const fn = (body: string, args = "{ id: v.id(\"users\") }", wrapper = "query") =>
  `${HEAD}export const f = ${wrapper}({ args: ${args}, handler: async (ctx, args) => {\n${body}\n} });\n`;
/** A probe of a bare statement, with the names a read is written against in scope. */
const stmt = (code: string) =>
  `${HEAD}declare const user: Doc<"users"> | null; declare const row: any; declare const member: any; declare const byId: Map<string, any>; declare const rows: any[]; declare const x: any; declare const u: any; declare const id: any;\nexport const f = async (ctx: any) => {\n${code}\n};\n`;

const READS: Record<string, string> = {
  "a field off a person": "const a = user?.email;",
  "a non-null receiver": "const a = user!.email;",
  "a receiver not named like a person": "const a = row.email;",
  "a nested receiver": "const a = member.user.email;",
  "an awaited get": "const a = (await ctx.db.get(id))?.email;",
  "a map lookup": "const a = byId.get(\"k\")?.email;",
  "a conditional": "const a = { email: x ? x.email : null };",
  "a mapped row": "const a = rows.map((m) => ({ email: m.email }));",
  "an element access": 'const a = row["email"];',
  "the alternate addresses": "const a = row.alternate_emails;",
  "a name fallback": "const a = { name: row.name ? row.name : row.email };",
  "a name fallback with ||": "const a = row.name || row.email;",
  "the part before the @": 'const a = u.email.split("@")[0];',
  "a stored copy of the author": "const a = row.author_email;",
  "a stored copy of the owner": "const a = { by: row.owner_email };",
  "a stored copy by element access": 'const a = row["author_email"];',
};
const PROBES: Record<string, string> = {};
/** A public query that answers with `expr`, for each teammate row `u`, with what `imports` brings in from packages/shared. */
const viaShared = (imports: string, expr: string) =>
  `${imports}\n${HEAD}export const f = query({ args: { id: v.id("users") }, handler: async (ctx, args) => {\nconst u: any = await ctx.db.get(args.id);\nreturn { a: ${expr} };\n} });\n`;
for (const [i, code] of Object.values(READS).entries()) PROBES[`read${i}`] = stmt(code);
Object.assign(PROBES, {
  sharedReader: viaShared('import { memberHandle } from "@codecast/shared/chat";', "memberHandle(u)"),
  sharedReaderAny: `import { memberHandle } from "@codecast/shared/chat";\nexport const f = (person: any) => ({ handle: memberHandle(person) });\n`,
  sharedReaderReexported: viaShared('import { memberHandle } from "./chatText";', "memberHandle(u)"),
  // A file of packages/shared that exists only here, one function for each way of reading.
  "../../shared/readers": `const local = (p: any) => p.email;\nexport const nested = (p: any) => local(p);\nexport const destructured = ({ email }: any) => email;\nexport const byKey = (p: any) => p["email"];\nexport const none = (p: any) => p.name;\n`,
  ...Object.fromEntries(["nested", "destructured", "byKey", "none"].map((f) => [`sharedReader_${f}`, `import { ${f} } from "@codecast/shared/readers.probe";\nexport const f = (person: any) => ${f}(person);\n`])),
  sharedReaderCallback: `import { memberHandle } from "@codecast/shared/chat";\nexport const f = (people: any[]) => people.map(memberHandle);\n`,
  sharedReaderNamespace: `import * as Chat from "@codecast/shared/chat";\nexport const f = (person: any) => Chat.memberHandle(person);\n`,
  sharedReaderSpelled: `import { memberHandle } from "@codecast/shared/chat";\nexport const f = (person: any) => memberHandle({ name: person.name, email: person.email });\n`,
  sharedOther: viaShared('import { botHandle } from "@codecast/shared/chat";', "botHandle(u.name)"),
  silentPackageReader: `import { handleOf } from "some-package";\nexport const f = (person: any) => handleOf(person);\n`,
  destructure: stmt("const { email } = row;"),
  destructureRenamed: stmt("const { name, email: address } = row;"),
  destructureParam: stmt("const g = ({ email }: any) => email;"),
  destructureStored: stmt("const g = ({ author_email }: any) => author_email;"),
  destructureAssign: stmt("let email; ({ email } = row); return email;"),
  destructureAssignRenamed: stmt("let address; ({ email: address } = row); return address;"),
  okAssignOther: stmt("let name; ({ name } = row); return name;"),
  // A whole users row, in every shape the review lists. The id of each get comes from the types.
  returnGetByArg: fn("return await ctx.db.get(args.id);"),
  returnGetByTypedId: `${HEAD}import type { QueryCtx } from "./_generated/server";\nconst load = (ctx: QueryCtx, id: Id<"users">) => ctx.db.get(id);\nexport const f = query({ args: {}, handler: async (ctx) => load(ctx, "x" as Id<"users">) });\n`,
  returnGetByRowField: fn('const ms = await ctx.db.query("team_memberships").collect();\nreturn await Promise.all(ms.map((m) => ctx.db.get(m.user_id)));', "{}"),
  returnGetByRowFieldOne: fn('const m = await ctx.db.query("team_memberships").first();\nreturn m ? await ctx.db.get(m.user_id) : null;', "{}"),
  returnVariable: fn("const u = await ctx.db.get(args.id);\nreturn u;"),
  returnQueryUsers: fn('return await ctx.db.query("users").collect();', "{}"),
  returnFiltered: fn('const users = await ctx.db.query("users").collect();\nreturn users.filter((u) => u.name);', "{}"),
  returnFirst: fn('const users = await ctx.db.query("users").collect();\nreturn users[0];', "{}"),
  returnInObject: fn("const user = await ctx.db.get(args.id);\nreturn { ok: true, user };"),
  returnInList: fn("const user = await ctx.db.get(args.id);\nreturn { people: [{ role: 1, who: user }] };"),
  returnConditional: fn("const me = await ctx.db.get(args.id);\nreturn me ? me : null;"),
  returnAction: fn("return await ctx.runQuery(api.users.getCurrentUser, {});", "{}", "action").replace(HEAD, HEAD + 'import { api } from "./_generated/api";\n'),
  returnTaskIsFine: fn("return await ctx.db.get(args.id);", '{ id: v.id("tasks") }'),
  // The three queries of the third review, as written there: each hands a hidden address to a signed-out caller.
  reviewLoopPush: fn('const members = await ctx.db.query("team_memberships").collect();\nconst out: any[] = [];\nfor (const m of members) {\n  const user = await ctx.db.get(m.user_id);\n  out.push({ role: m.role, user });\n}\nreturn out;', "{}"),
  reviewLaterAssignment: fn("let person = null;\nperson = await ctx.db.get(args.id);\nreturn person;"),
  reviewTwoArgumentGet: fn('return await ctx.db.get("users", args.id);'),
  // What defines a variable: an assignment (also `??=`, also a `let` with no value), what is pushed, added or set into it.
  assignNullish: fn("let person: any;\nperson ??= await ctx.db.get(args.id);\nreturn person;"),
  assignTypedLet: fn('let person: Doc<"users"> | undefined;\nif (args.id) person = (globalThis as any).person;\nreturn person;'),
  assignDestructured: fn("let a: any;\nlet b: any;\n[a, b] = await Promise.all([ctx.db.get(args.id), 1]);\nreturn a;"),
  assignOtherTable: fn("let task = null;\ntask = await ctx.db.get(args.id);\nreturn task;", '{ id: v.id("tasks") }'),
  addUnshift: fn('const out: any[] = [];\nout.unshift(await ctx.db.get(args.id));\nreturn out;'),
  addSet: fn('const byId = new Map<string, any>();\nconst user = await ctx.db.get(args.id);\nbyId.set("k", user);\nreturn [...byId.values()];'),
  addSetOfIds: fn('const seen = new Set<any>();\nseen.add(await ctx.db.get(args.id));\nreturn [...seen];'),
  addMember: fn("const out: any = {};\nout.user = await ctx.db.get(args.id);\nreturn out;"),
  addOtherTable: fn('const out: any[] = [];\nconst task = await ctx.db.get(args.id);\nout.push({ task });\nreturn out;', '{ id: v.id("tasks") }'),
  addIdsThenGet: fn('const ids: any[] = [];\nids.push(args.id);\nconst rows: any[] = [];\nfor (const id of ids) rows.push(await ctx.db.get(id));\nreturn rows;'),
  newMap: fn('const users = await ctx.db.query("users").collect();\nconst byId = new Map(users.map((u) => [u._id, u]));\nreturn byId.get(args.key);', "{ key: v.string() }"),
  newSet: fn('const users = await ctx.db.query("users").collect();\nreturn [...new Set(users)];', "{}"),
  newTyped: fn('const byId = new Map<string, Doc<"users">>();\nreturn byId.get(args.key);', "{ key: v.string() }"),
  asTyped: fn('const out = [] as Doc<"users">[];\nreturn out;', "{}"),
  // The two-argument get names its table.
  getNamedUsers: fn('return await ctx.db.get("users", args.id);'),
  getNamedTasks: fn('return await ctx.db.get("tasks", args.id);'),
  // An id validator that is a union keeps every table of it.
  unionWithUsers: fn("return await ctx.db.get(args.id);", '{ id: v.union(v.id("teams"), v.id("users")) }'),
  unionWithUsersFirst: fn("return await ctx.db.get(args.id);", '{ id: v.optional(v.union(v.id("users"), v.id("teams"), v.null())) }'),
  unionOfOthers: fn("return await ctx.db.get(args.id);", '{ id: v.union(v.id("tasks"), v.id("plans")) }'),
  // What the scan cannot follow is unresolved, never passed.
  handlerOpaque: `${HEAD}declare const handlers: any;\nexport const f = query({ args: { id: v.id("users") }, handler: handlers.read });\n`,
  handlerFollowed: `${HEAD}const reader = async (ctx: any, args: any) => await ctx.db.get(args.id);\nexport const f = query({ args: { id: v.id("users") }, handler: reader });\n`,
  handlerFollowedTask: `${HEAD}const reader = async (ctx: any, args: any) => await ctx.db.get(args.id);\nexport const f = query({ args: { id: v.id("tasks") }, handler: reader });\n`,
  handlerWrapped: `${HEAD}declare const withAuth: (f: any) => any;\nexport const f = query({ args: { id: v.id("users") }, handler: withAuth(async (ctx: any, args: any) => await ctx.db.get(args.id)) });\n`,
  argsShared: `${HEAD}const sharedArgs = { id: v.id("users") };\nexport const f = query({ args: sharedArgs, handler: async (ctx, args) => await ctx.db.get(args.id) });\n`,
  argsSpread: `${HEAD}const sharedArgs = { id: v.id("users") };\nexport const f = query({ args: { ...sharedArgs }, handler: async (ctx, args) => await ctx.db.get(args.id) });\n`,
  argsSharedUnused: `${HEAD}const sharedArgs = { id: v.id("users") };\nexport const f = query({ args: sharedArgs, handler: async (ctx) => ({ ok: true }) });\n`,
  thenFollowed: fn("return ctx.db.get(args.id).then((u) => u);"),
  thenField: fn("return ctx.db.get(args.id).then((u) => u?.name);"),
  thenNamed: `${HEAD}declare const pick: (u: any) => any;\nexport const f = query({ args: { id: v.id("users") }, handler: async (ctx, args) => ctx.db.get(args.id).then(pick) });\n`,
  thenCatch: fn("return await ctx.db.get(args.id).catch(() => null);"),
  queryInVariable: fn('const q = ctx.db.query("users");\nreturn await q.collect();', "{}"),
  queryInVariableOther: fn('const q = ctx.db.query("tasks");\nreturn await q.collect();', "{}"),
  queryReassigned: fn('let q: any = ctx.db.query("users");\nq = q.order("desc");\nreturn await q.take(3);', "{}"),
  queryAsParameter: `${HEAD}const readAll = (q: any) => q.collect();\nexport const f = query({ args: {}, handler: async (ctx) => readAll(ctx.db.query("users")) });\n`,
  // Spreads and copies of a row.
  spreadRow: fn("const user = await ctx.db.get(args.id);\nconst out = { ...user, extra: 1 };\nreturn Object.keys(out).length;"),
  spreadConditional: fn("const user = await ctx.db.get(args.id);\nconst out = { ...(user ? user : {}) };\nreturn Object.keys(out).length;"),
  spreadList: fn('const users = await ctx.db.query("users").collect();\nconst out = [...users];\nreturn out.length;', "{}"),
  spreadAwaited: fn("const out = { ...(await ctx.db.get(args.id)) };\nreturn Object.keys(out);"),
  restRow: fn("const user = await ctx.db.get(args.id);\nif (!user) return null;\nconst { password, ...rest } = user;\nreturn rest;"),
  copyAssign: fn("const user = await ctx.db.get(args.id);\nreturn Object.assign({}, user).name;"),
  copyStringify: fn("const user = await ctx.db.get(args.id);\nreturn JSON.stringify(user);"),
  // An id the scan cannot trace is flagged when what it gets is returned or spread.
  unresolvedReturn: fn("return await ctx.db.get(JSON.parse(args.raw));", "{ raw: v.string() }"),
  unresolvedSpread: fn("const out = { ...(await ctx.db.get(JSON.parse(args.raw))) };\nreturn Object.keys(out).length;", "{ raw: v.string() }"),
  unresolvedMapped: fn("const ids = JSON.parse(args.raw);\nreturn await Promise.all(ids.map((id: Id<\"users\">) => ctx.db.get(JSON.parse(id))));", "{ raw: v.string() }"),
  resolvedList: fn("return await Promise.all(args.ids.map((id) => ctx.db.get(id)));", '{ ids: v.array(v.id("users")) }'),
  resolvedOtherList: fn("return await Promise.all(args.ids.map((id) => ctx.db.get(id)));", '{ ids: v.array(v.id("tasks")) }'),
  resolvedDestructured: fn("const { id } = args;\nreturn await ctx.db.get(id);"),
  // Not rows, not public, or through the helper: nothing to flag.
  okProjection: fn("const user = await ctx.db.get(args.id);\nreturn user ? { _id: user._id, name: user.name } : null;"),
  okTask: fn("const t = await ctx.db.get(args.id);\nreturn { ...t };", '{ id: v.id("tasks") }'),
  okInternal: fn("return await ctx.db.get(args.id);", '{ id: v.id("users") }', "internalQuery"),
  okHelper: `${HEAD}import { emailFor } from "./lib/personNaming";\ndeclare const viewer: unknown;\nexport const f = query({ args: { id: v.id("users") }, handler: async (ctx, args) => {\nconst user = await ctx.db.get(args.id);\nreturn { email: emailFor(user, viewer) };\n} });\n`,
  okName: fn("const user = await ctx.db.get(args.id);\nreturn { name: user?.name ?? user?.github_username };"),
  twoFields: stmt("const a = { a: row.email, b: member.email };"),
  okWrite: stmt("row.email = x;"),
  okComment: stmt("// user.email\nconst a = 'user.email';"),
});

// The fourth review: four ordinary shapes the scan missed, and the general rule that ends the hunt for shapes.
const CALL_HEAD = `${HEAD}import { personNameFor } from "./lib/personNaming";\n`;
const DEEP_LOAD = `${HEAD}async function load(ctx: any, id: Id<"users">) { return await ctx.db.get(id); }\n`;
/** The query of the fifth review: a row got in a mapped callback, then filtered and sliced inside the returned object. */
const deepBody = (get: string) =>
  `const memberships = await ctx.db.query("team_memberships").collect();\nconst rows = await Promise.all(memberships.map(async (m) => {\n${get}\nreturn { role: m.role, user };\n}));\nreturn { members: rows.filter((r) => r.user).slice(0, 20) };`;
const deep = (get: string) => `export const f = query({ args: {}, handler: async (ctx) => {\n${deepBody(get)}\n} });\n`;
/** The same query in a top-level helper of the file, the last of `via` called by the handler and each calling the one before it. */
const deepShared = (...via: string[]) =>
  `${DEEP_LOAD}const listMembers = async (ctx: any) => {\n${deepBody("const user = await load(ctx, m.user_id);")}\n};\n${via.map((n, k) => `const ${n} = async (ctx: any) => await ${via[k - 1] ?? "listMembers"}(ctx);\n`).join("")}export const f = query({ args: {}, handler: async (ctx) => await ${via.at(-1) ?? "listMembers"}(ctx) });\n`;
const USERS_ALL = 'const users = await ctx.db.query("users").collect();';
Object.assign(PROBES, {
  // `.page` of a users query is rows.
  pageResult: fn('const result = await ctx.db.query("users").paginate({ numItems: 5, cursor: null });\nreturn { people: result.page };', "{}"),
  pageDestructured: fn('const { page } = await ctx.db.query("users").paginate({ numItems: 5, cursor: null });\nreturn page;', "{}"),
  pageOther: fn('const result = await ctx.db.query("tasks").paginate({ numItems: 5, cursor: null });\nreturn { items: result.page };', "{}"),
  // A function declared inside the handler.
  localHelperTyped: fn("const load = async (id: Id<\"users\">) => await ctx.db.get(id);\nreturn await load(args.id);"),
  localHelperUntyped: fn("const load = async (id: any) => await ctx.db.get(id);\nreturn await load(args.id);"),
  localHelperOther: fn("const load = async (id: Id<\"tasks\">) => await ctx.db.get(id);\nreturn await load(args.id);", '{ id: v.id("tasks") }'),
  localFunction: fn("async function load(id: Id<\"users\">) { return await ctx.db.get(id); }\nreturn await load(args.id);"),
  // A named loader and a named mapper.
  namedLoader: fn("const load = async (id: Id<\"users\">) => await ctx.db.get(id);\nreturn await Promise.all(args.ids.map(load));", '{ ids: v.array(v.id("users")) }'),
  namedLoaderUntyped: fn("const load = async (id: any) => await ctx.db.get(id);\nreturn await Promise.all(args.ids.map(load));", '{ ids: v.array(v.id("users")) }'),
  namedLoaderOther: fn("const load = async (id: Id<\"tasks\">) => await ctx.db.get(id);\nreturn await Promise.all(args.ids.map(load));", '{ ids: v.array(v.id("tasks")) }'),
  namedMapper: `${HEAD}const withRole = (u: Doc<"users">) => ({ ...u, role: "member" });\nexport const f = query({ args: {}, handler: async (ctx) => {\n${USERS_ALL}\nreturn users.map(withRole);\n} });\n`,
  namedMapperProjection: `${HEAD}const withRole = (u: Doc<"users">) => ({ name: u.name, role: "member" });\nexport const f = query({ args: {}, handler: async (ctx) => {\n${USERS_ALL}\nreturn users.map(withRole);\n} });\n`,
  namedMapperOther: `${HEAD}const withRole = (u: Doc<"tasks">) => ({ title: u.title });\nexport const f = query({ args: {}, handler: async (ctx) => {\nconst tasks = await ctx.db.query("tasks").collect();\nreturn tasks.map(withRole);\n} });\n`,
  namedMapperUnknown: `${HEAD}declare const decorate: any;\nexport const f = query({ args: {}, handler: async (ctx) => {\n${USERS_ALL}\nreturn users.map(decorate);\n} });\n`,
  namedFlatMapper: `${HEAD}const pair = (u: Doc<"users">) => [u, u];\nexport const f = query({ args: {}, handler: async (ctx) => {\n${USERS_ALL}\nreturn users.flatMap(pair);\n} });\n`,
  namedPredicate: `${HEAD}declare const isActive: any;\nexport const f = query({ args: {}, handler: async (ctx) => {\n${USERS_ALL}\nreturn users.filter(isActive).length;\n} });\n`,
  // The general rule: a users row into a call the scan cannot follow is unresolved.
  responseJson: fn("const user = await ctx.db.get(args.id);\nreturn Response.json(user);"),
  namespaceUnknown: fn("const user = await ctx.db.get(args.id);\ndeclare const Users: any;\nreturn Users.render(user).length;"),
  anyParameter: `${HEAD}const show = (u: any) => u;\nexport const f = query({ args: { id: v.id("users") }, handler: async (ctx, args) => {\nconst user = await ctx.db.get(args.id);\nreturn show(user);\n} });\n`,
  anyParameterSpread: `${HEAD}const copy = (u: any) => ({ ...u });\nexport const f = query({ args: { id: v.id("users") }, handler: async (ctx, args) => {\nconst user = await ctx.db.get(args.id);\nreturn copy(user);\n} });\n`,
  anyParameterStore: `${HEAD}declare const sink: any;\nconst keep = (u: any) => { sink.push(u); return 1; };\nexport const f = query({ args: { id: v.id("users") }, handler: async (ctx, args) => {\nconst user = await ctx.db.get(args.id);\nreturn keep(user);\n} });\n`,
  idField: fn('const scope = { ...(args as any), who: await ctx.db.get(args.id) };\nreturn makeThing({ id: scope._id });'),
  idFieldRow: fn('const scope = { ...(args as any), who: await ctx.db.get(args.id) };\nreturn makeThing({ id: scope.who });'),
  indexedType: fn('const tell = async (from: Doc<"users">["_id"]) => { await enqueueIt(from); };\nawait tell(args.id as any);\nreturn 1;'),
  indexedTypeRow: fn('const tell = async (from: Doc<"users">) => { await enqueueIt(from); };\nawait tell(await ctx.db.get(args.id) as any);\nreturn 1;'),
  destructuredScalar: fn('const scope = { people: await ctx.db.query("users").collect(), ids: [1] };\nconst { ids } = scope;\nreturn makeThing({ ids });'),
  destructuredRows: fn('const scope = { people: await ctx.db.query("users").collect(), ids: [1] };\nconst { people } = scope;\nreturn makeThing({ people });'),
  annotatedHelper: fn('const armed = async (): Promise<Doc<"tasks">[]> => (args.id ? [] : mystery(ctx).collect());\nreturn [...(await armed())];'),
  annotatedHelperUsers: fn('const armed = async (): Promise<Doc<"users">[]> => (args.id ? [] : mystery(ctx).collect());\nreturn [...(await armed())];'),
  silentComputedKey: fn('const other: any = await mystery(ctx);\nreturn { shown: other["em" + "ail"] };'),
  silentHolderIntoCall: fn('const scope = { who: await ctx.db.get(args.id), n: 1 };\nreturn makeThing(scope);'),
  silentHolderReceiver: fn('const scope = { who: await ctx.db.get(args.id), n: 1 };\nreturn scope.save();'),
  silentAnyValidator: fn('const user = await ctx.db.get(args.id);\nreturn makeThing(user);', '{ id: v.any() }'),
  silentRunWithRow: fn('const user = await ctx.db.get(args.id);\nawait ctx.runMutation(internal.things.keep, { user });\nreturn 1;'),
  silentRunAfterRow: fn('const user = await ctx.db.get(args.id);\nawait ctx.scheduler.runAfter(0, internal.things.keep, { user });\nreturn 1;'),
  silentPickFromHolder: fn('const scope = { who: await ctx.db.get(args.id), n: 1 };\nconst pick = (s: any) => s.who;\nreturn pick(scope);'),
  silentSink: `${HEAD}declare const sink: any;\nexport const f = query({ args: { id: v.id("users") }, handler: async (ctx, args) => {\nconst user = await ctx.db.get(args.id);\nsink.push(user);\nreturn 1;\n} });\n`,
  // The fifth review: a call nested deep in the expression, through one function and through three.
  deepCall: `${DEEP_LOAD}${deep("const user = await load(ctx, m.user_id);")}`,
  deepCallNested: `${DEEP_LOAD}const outer = async (ctx: any, id: Id<"users">) => { const one = await load(ctx, id); return one; };\n${deep("const user = await outer(ctx, m.user_id);")}`,
  deepCallOther: `${DEEP_LOAD.replace('Id<"users">', 'Id<"tasks">')}${deep("const user = await load(ctx, m.user_id as any);")}`,
  deepCallWithRow: `${HEAD}const s1 = (u: any) => ({ u });\nconst s2 = (u: any) => { const k = s1(u); return k; };\nconst s3 = (u: any) => { const k = s2(u); return { k }; };\n${deep("const user = s3(await ctx.db.get(m.user_id));")}`,
  deepNamespace: `${HEAD}import * as Users from "./nsTarget.probe";\n${deep("const user = await Users.loadUser(ctx, m.user_id);")}`,
  deepMapper: `${HEAD}const s1 = (u: any) => ({ u });\nconst s2 = (u: any) => { const k = s1(u); return k; };\n${deep("const user = [await ctx.db.get(m.user_id)].map(s2);")}`,
  deepShared: deepShared(),
  deepSharedTwice: deepShared("roster"),
  deepApiRef: fn("const rows = (await Promise.all([1].map(async () => { const user = await ctx.runQuery(api.users.getCurrentUser, {}); return user ? { user } : null; }))).filter((r: any) => r).slice(0, 5);\nreturn rows;", "{}", "action").replace(HEAD, HEAD + 'import { api } from "./_generated/api";\n'),
  // Three helpers down the limit stops the scan, so what the read of the last copy gave up on must not be kept for the return.
  testedCopy: `${DEEP_LOAD}const pick = async (ctx: any, id: Id<"users">) => {\nconst user = await load(ctx, id);\nconst a1 = user; const a2 = a1; const a3 = a2; const a4 = a3; const a5 = a4; const a6 = a5; const a7 = a6;\nif (!a7) return { none: a7 };\nreturn user;\n};\nconst second = async (ctx: any, id: Id<"users">) => await pick(ctx, id);\nconst third = async (ctx: any, id: Id<"users">) => await second(ctx, id);\n${fn("return await third(ctx, args.id);").slice(HEAD.length)}`,
  localCycle: fn("const a = async (n: number): Promise<any> => { const r = n ? await b(n - 1) : null; return r ?? (await ctx.db.get(args.id)); };\nconst b = async (n: number): Promise<any> => { const s = await a(n); return s; };\nconst first = { ...(await a(1)) };\nreturn { second: await b(1) };"),
  localCycleB: fn("const a = async (n: number): Promise<any> => { const r = n ? await b(n - 1) : null; return r ?? (await ctx.db.get(args.id)); };\nconst b = async (n: number): Promise<any> => { const s = await a(n); return s; };\nconst first = { ...(await b(1)) };\nreturn { second: await a(1) };"),
  silentCalledInPlace: fn("return await (async () => await ctx.db.get(args.id))();"),
  silentPushIntoGroup: fn('const g: any = {};\nconst u = await ctx.db.get(args.id);\n(g["k"] ??= []).push(u);\nreturn g;'),
  silentPackageHelper: fn('return await asyncMap(args.ids, (id) => ctx.db.get(id));', '{ ids: v.array(v.id("users")) }').replace(HEAD, `${HEAD}import { asyncMap } from "convex-helpers";\n`),
  silentFromAsync: fn('return await Array.fromAsync(args.ids, (id) => ctx.db.get(id));', '{ ids: v.array(v.id("users")) }'),
  silentPickByKey: `${HEAD}const pick = (o: any, keys: string[]) => Object.fromEntries(keys.map((k) => [k, o[k]]));\nexport const f = query({ args: { id: v.id("users") }, handler: async (ctx, args) => {\nconst u = await ctx.db.get(args.id);\nreturn pick(u, ["email"]);\n} });\n`,
  silentInternalRow: fn("return await ctx.db.get(args.id);", '{ id: v.id("users") }', "internalQuery"),
  silentWholeDevices: fn('return await ctx.db.query("devices").collect();', "{}"),
  silentWholeShares: fn('return await ctx.db.query("account_shares").collect();', "{}"),
  silentWholeCommits: fn('return await ctx.db.query("commits").collect();', "{}"),
  silentWholeReplays: fn('return await ctx.db.query("replays").collect();', "{}"),
  silentWholeComments: fn('return await ctx.db.query("artifact_comments").collect();', "{}"),
  silentBuilderObject: `${HEAD}const b = { query };\nexport const f = b.query({ args: { id: v.id("users") }, handler: async (ctx, args) => await ctx.db.get(args.id) });\n`,
  cycleOrder: fn('let x: any = null;\nlet y: any = await ctx.db.get(args.id);\ny = x;\nx = y;\nconst first = { ...y };\nreturn { ...x };'),
  cycleOrderB: fn('let x: any = null;\nlet y: any = await ctx.db.get(args.id);\ny = x;\nx = y;\nconst first = { ...x };\nreturn { ...y };'),
  silentLongChain: fn('const a0 = await ctx.db.get(args.id);\nconst a1 = a0;\nconst a2 = a1;\nconst a3 = a2;\nconst a4 = a3;\nconst a5 = a4;\nconst a6 = a5;\nconst a7 = a6;\nconst a8 = a7;\nconst a9 = a8;\nconst a10 = a9;\nconst a11 = a10;\nconst a12 = a11;\nconst a13 = a12;\nconst a14 = a13;\nconst a15 = a14;\nconst a16 = a15;\nreturn { ...a16 };'),
  longChain: fn('const a0 = await ctx.db.get(args.id);\nconst a1 = a0;\nconst a2 = a1;\nconst a3 = a2;\nconst a4 = a3;\nconst a5 = a4;\nconst a6 = a5;\nreturn { ...a6 };'),
  chainThenShort: fn('const a0 = await ctx.db.get(args.id);\nconst a1 = a0;\nconst a2 = a1;\nconst a3 = a2;\nconst a4 = a3;\nconst a5 = a4;\nconst a6 = a5;\nconst a7 = a6;\nconst a8 = a7;\nconst a9 = a8;\nconst a10 = a9;\nconst a11 = a10;\nconst a12 = a11;\nconst a13 = a12;\nconst a14 = a13;\nconst a15 = a14;\nconst a16 = a15;\nconst late = { ...a16 };\nconst early = { ...a5 };\nreturn 1;'),
  typedParameter: `${HEAD}const show = (u: Doc<"users">) => ({ name: u.name });\nexport const f = query({ args: { id: v.id("users") }, handler: async (ctx, args) => {\nconst user = await ctx.db.get(args.id);\nreturn show(user);\n} });\n`,
  rowIntoNew: fn("const user = await ctx.db.get(args.id);\nreturn new Response(user as any);"),
  rowIntoMethod: fn("const user = await ctx.db.get(args.id);\nreturn (await fetch('x', { body: user as any })).ok;"),
  harmlessCalls: fn("const user = await ctx.db.get(args.id);\nif (!user) return null;\nconsole.log(user);\nawait ctx.db.patch(user._id, { name: String(user.name) });\nreturn personNameFor(user, null);").replace(HEAD, CALL_HEAD),
  concatRows: fn(`${USERS_ALL}\nconst out: any[] = [];\nreturn out.concat(users);`, "{}"),
  allSettled: fn("return await Promise.allSettled(args.ids.map((id) => ctx.db.get(id)));", '{ ids: v.array(v.id("users")) }'),
  dbAlias: fn("const d = ctx.db;\nreturn await d.get(args.id);"),
  dbAliasQuery: fn('const d = ctx.db;\nreturn await d.query("users").collect();', "{}"),
  dbAliasOther: fn('const d = ctx.db;\nreturn await d.query("tasks").collect();', "{}"),
  noHandlerKey: `${HEAD}export const f = query(async (ctx) => await ctx.db.query("users").collect());\n`,
  noHandlerKeyOther: `${HEAD}export const f = query(async (ctx) => await ctx.db.query("tasks").collect());\n`,
  nsTarget: `${HEAD}export const loadUser = async (ctx: any, id: Id<"users">) => await ctx.db.get(id);\nexport const loadTask = async (ctx: any, id: Id<"tasks">) => await ctx.db.get(id);\n`,
  nsCall: `${HEAD}import * as Users from "./nsTarget.probe";\nexport const f = query({ args: { id: v.id("users") }, handler: async (ctx, args) => await Users.loadUser(ctx, args.id) });\n`,
  reTarget: `export { loadUser } from "./nsTarget.probe";\n`,
  reCall: `${HEAD}import { loadUser } from "./reTarget.probe";\nexport const f = query({ args: { id: v.id("users") }, handler: async (ctx, args) => await loadUser(ctx, args.id) });\n`,
  nsCallOther: `${HEAD}import * as Users from "./nsTarget.probe";\nexport const f = query({ args: { id: v.id("tasks") }, handler: async (ctx, args) => await Users.loadTask(ctx, args.id) });\n`,
});

// One scan for every test in this file: building the program is the cost, and it is paid at load.
const SCAN = scan(PROBES);
const FOUND = SCAN.found;
const hits = (probe: string): Hit[] => {
  const h = SCAN.probes.get(probe);
  if (!h) throw new Error(`probe ${probe} was not scanned`);
  return h;
};
const kinds = (probe: string): HitKind[] => hits(probe).map((h) => h.kind).sort();

/** What is wrong with a scan result against the list. */
function problems(found: Map<string, number>, allowed: Map<string, Allowed>) {
  const unlisted: string[] = [];
  const over: string[] = [];
  for (const [key, n] of found) {
    const a = allowed.get(key);
    if (!a) unlisted.push(`${key} (${n})`);
    else if (n > a.n) over.push(`${key}: ${n} reads, ${a.n} allowed`);
  }
  const stale = [...allowed].filter(([k, a]) => (found.get(k) ?? 0) < a.n).map(([k, a]) => `${k}: ${found.get(k) ?? 0} reads, ${a.n} listed`);
  return { unlisted, over, stale };
}

test("no function reads another person's address without being listed", () => {
  const { unlisted, over } = problems(FOUND, ALLOWED);
  expect(unlisted).toEqual([]);
  expect(over).toEqual([]);
});

test("every listed read still exists, so the list only shrinks", () => {
  expect(problems(FOUND, ALLOWED).stale).toEqual([]);
});

test("no entry is left for a later change: every one is argued as allowed", () => {
  expect([...ALLOWED].filter(([, a]) => a.kind === "next").map(([k]) => k)).toEqual([]);
});

test("every entry says why it is allowed", () => {
  expect([...ALLOWED].filter(([, a]) => !a.why.trim() || a.n < 1).map(([k]) => k)).toEqual([]);
});

test("a split entry gives each part its own count and reason, and a `next` part makes it `next`", () => {
  const split = [...ALLOWED].filter(([, a]) => a.parts);
  expect(split.length).toBeGreaterThan(0);
  for (const [key, a] of split) {
    expect({ key, sum: a.parts!.reduce((s, p) => s + p.n, 0) }).toEqual({ key, sum: a.n });
    expect({ key, bare: a.parts!.filter((p) => !p.why.trim() || p.n < 1).length }).toEqual({ key, bare: 0 });
    expect({ key, kind: a.kind }).toEqual({ key, kind: a.parts!.some((p) => p.kind === "next") ? "next" : a.parts![0].kind });
  }
  // The four places the review named are closed, each with its own `server` part and none left for later.
  for (const key of ["teamDiscovery.ts:requestToJoin", "teams.ts:addTeamMember", "slackSync.ts:pushContext", "artifacts.ts:submitComments"]) {
    expect({ key, next: ALLOWED.get(key)?.parts?.some((p) => p.kind === "next") ?? false }).toEqual({ key, next: false });
  }
});

test("the scan finds every shape the guard exists for", () => {
  for (const [i, what] of Object.keys(READS).entries()) expect({ what, kinds: kinds(`read${i}`) }).toEqual({ what, kinds: ["read"] });
  expect(kinds("destructure")).toEqual(["destructure"]);
  expect(kinds("destructureRenamed")).toEqual(["destructure"]);
  expect(kinds("destructureParam")).toEqual(["destructure"]);
  expect(kinds("destructureStored")).toEqual(["destructure"]);
  expect(kinds("destructureAssign")).toEqual(["destructure"]);
  expect(kinds("destructureAssignRenamed")).toEqual(["destructure"]);
  expect(kinds("okAssignOther")).toEqual([]);
});

test("a call to a shared function that reads the address is a read, however it is reached", () => {
  for (const probe of ["sharedReader", "sharedReaderAny", "sharedReaderReexported", "sharedReader_nested", "sharedReader_destructured", "sharedReader_byKey", "sharedReaderCallback", "sharedReaderNamespace"]) {
    expect({ probe, kinds: kinds(probe) }).toEqual({ probe, kinds: ["read"] });
  }
  // The address spelled out in the call is the one read, not two.
  expect(kinds("sharedReaderSpelled")).toEqual(["read"]);
  expect(kinds("sharedOther")).toEqual([]);
  expect(kinds("sharedReader_none")).toEqual([]);
});

test("a public function that returns a users row is found, whatever the id or the variable is called", () => {
  for (const probe of [
    "returnGetByArg", "returnGetByTypedId", "returnGetByRowField", "returnGetByRowFieldOne", "returnVariable", "returnQueryUsers",
    "returnFiltered", "returnFirst", "returnInObject", "returnInList", "returnConditional", "returnAction",
  ]) expect({ probe, kinds: kinds(probe) }).toEqual({ probe, kinds: ["return"] });
});

test("the three queries of the third review are found", () => {
  for (const probe of ["reviewLoopPush", "reviewLaterAssignment", "reviewTwoArgumentGet"]) expect({ probe, kinds: kinds(probe) }).toEqual({ probe, kinds: ["return"] });
});

test("an assignment, a push, an add and a set define the variable, and a new Map or Set holds what it is built from", () => {
  for (const probe of ["assignNullish", "assignTypedLet", "assignDestructured", "addUnshift", "addMember", "addIdsThenGet", "newMap", "newTyped", "asTyped"]) {
    expect({ probe, kinds: kinds(probe) }).toEqual({ probe, kinds: ["return"] });
  }
  // A spread of what was added is a spread as well as a return.
  for (const probe of ["addSet", "addSetOfIds", "newSet"]) expect({ probe, kinds: kinds(probe) }).toEqual({ probe, kinds: ["return", "spread"] });
  for (const probe of ["assignOtherTable", "addOtherTable"]) expect({ probe, kinds: kinds(probe) }).toEqual({ probe, kinds: [] });
});

test("the two-argument get is read by its table name, and a union of ids keeps every table", () => {
  expect(kinds("getNamedUsers")).toEqual(["return"]);
  expect(kinds("getNamedTasks")).toEqual([]);
  // Teams or users: it may be a users row, so it is flagged as that, not passed.
  expect(kinds("unionWithUsers")).toEqual(["unresolved"]);
  expect(kinds("unionWithUsersFirst")).toEqual(["unresolved"]);
  expect(kinds("unionOfOthers")).toEqual([]);
});

test("a handler or args the scan cannot follow is unresolved, and one it can follow is followed", () => {
  expect(kinds("handlerOpaque")).toEqual(["unresolved"]);
  expect(kinds("handlerFollowed")).toEqual(["return"]);
  expect(kinds("handlerFollowedTask")).toEqual([]);
  expect(kinds("handlerWrapped")).toEqual(["return"]);
  expect(kinds("argsShared")).toEqual(["unresolved"]);
  expect(kinds("argsSpread")).toEqual(["unresolved"]);
  expect(kinds("argsSharedUnused")).toEqual([]);
});

test("a promise chain is followed through then, and a callback named elsewhere is unresolved", () => {
  expect(kinds("thenFollowed")).toEqual(["return"]);
  expect(kinds("thenField")).toEqual([]);
  expect(kinds("thenNamed")).toEqual(["unresolved"]);
  expect(kinds("thenCatch")).toEqual(["return"]);
});

test("a query held in a variable is followed to its table, and one the scan cannot trace is unresolved", () => {
  expect(kinds("queryInVariable")).toEqual(["return"]);
  expect(kinds("queryInVariableOther")).toEqual([]);
  expect(kinds("queryReassigned")).toEqual(["return"]);
  expect(kinds("queryAsParameter")).toEqual(["unresolved"]);
});

test("a spread, a rest or a copy of a users row is found", () => {
  for (const probe of ["spreadRow", "spreadConditional", "spreadList", "spreadAwaited", "restRow", "copyAssign", "copyStringify"]) {
    expect({ probe, kinds: kinds(probe).includes("unresolved") }).toEqual({ probe, kinds: false });
    expect({ probe, found: hits(probe).length > 0 }).toEqual({ probe, found: true });
  }
  expect(kinds("spreadRow")).toEqual(["spread"]);
  expect(kinds("spreadConditional")).toEqual(["spread"]);
  expect(kinds("spreadList")).toEqual(["spread"]);
  expect(kinds("spreadAwaited")).toEqual(["spread"]);
  expect(kinds("restRow")).toEqual(["rest", "return"]);
  expect(kinds("copyAssign")).toEqual(["spread"]);
  expect(kinds("copyStringify")).toEqual(["spread"]);
});

test("an id the scan cannot trace is flagged, not passed", () => {
  expect(kinds("unresolvedReturn")).toEqual(["unresolved"]);
  expect(kinds("unresolvedSpread")).toEqual(["unresolved"]);
  expect(kinds("unresolvedMapped")).toEqual(["unresolved"]);
});

test("an id is traced through the args validators, a list of ids and a destructured arg", () => {
  expect(kinds("resolvedList")).toEqual(["return"]);
  expect(kinds("resolvedOtherList")).toEqual([]);
  expect(kinds("resolvedDestructured")).toEqual(["return"]);
});

test("the scan passes a read through the helper and what is not a row or a read", () => {
  for (const probe of ["returnTaskIsFine", "okProjection", "okTask", "okInternal", "okHelper", "okName", "okWrite", "okComment"]) {
    expect({ probe, kinds: kinds(probe) }).toEqual({ probe, kinds: [] });
  }
});

test("a second read in a listed function, an unlisted one, and a stale entry all fail", () => {
  const allowed = new Map<string, Allowed>([["a.ts:f", { n: 1, kind: "next", why: "x" }]]);
  expect(problems(new Map([["a.ts:f", 1]]), allowed)).toEqual({ unlisted: [], over: [], stale: [] });
  expect(problems(new Map([["a.ts:f", 2]]), allowed).over).toHaveLength(1);
  expect(problems(new Map([["a.ts:f", 1], ["a.ts:g", 1]]), allowed).unlisted).toHaveLength(1);
  expect(problems(new Map(), allowed).stale).toHaveLength(1);
  // The same read counted per unit: two fields in one function are two.
  expect(hits("twoFields")).toHaveLength(2);
});

// Each of these gave an address to someone other than its owner. It is no longer `next`: either it names no address now, or
// the address stays on purpose and the PR lists it as an exception (the product needs it).
test("what reached another person, another person's machine or a connected product is closed or written down", () => {
  const closed = [
    "teamHosts.ts:accountGitIdentity", // a person who hides gets a no-reply address and a name that is not the address
    "teamHosts.ts:performJoinTeamHost", // the Linux user name is not built from a hider's address, or a name that is the address
    "sources/app.ts:callContext", // a person who hides is the product's actor by id
    "changes.ts:projectCommit", // the address stays inside the changes pipeline
    "issueSync.ts:providerAssignee", // sent to the connected tracker to find the person: an exception
    "issueSync.ts:taskPushContext",
    "issueSync.ts:newTaskPushContext",
    "http.ts:(top level)", // /cli/search and /cli/feed answer with what the namer gives the caller
    "lib/recoveryRecord.ts:recoveryDecision", // the switch notice names the logins to the device's owner only
    "lineTrial.ts:trialQuota", // the trial's login goes to the person who turned the trial on only
    "orgProposals.ts:get", // the author is named through the namer
    "orgProposals.ts:readProposal",
    "conversations.ts:searchForCLI", // the rows /cli/search answers with carry no owner_email or author_email
    "conversations.ts:feedForCLI",
    "chat.ts:listPeople", // a hider's handle is built from their name and the end of their id, never the part before the @
    "chat.ts:dmOthers", // the same handle
    "channels/linqInbound.ts:handleInbound", // the same handle
    "channels/textRail.ts:resolveTextRecipient", // the same handle
    "initiatives.ts:signature", // an entry is signed by the name, the GitHub login or Teammate
    "lib/orgPeopleEvidence.ts:tallyPeopleEvidence", // the same handle
    "org.ts:orgPersonRow", // the same handle
    "orgPeople.ts:computePersonDetail", // the same handle
    "orgPeople.ts:roleReportsOf", // the same handle
    "slackSync.ts:teammateHandles", // the same handle
    "accountSwitch.ts:autoSwitchCheck", // the notice names the logins to the device's owner only
    "lib/switchAsk.ts:notifySwitchAsk", // the same notice
  ];
  for (const unit of closed) expect({ unit, kind: ALLOWED.get(unit)?.kind }).not.toEqual({ unit, kind: "next" });
  for (const unit of closed) expect({ unit, listed: ALLOWED.has(unit) }).toEqual({ unit, listed: true });
});

test("the four shapes of the fourth review are found: .page, a helper inside the handler, a named loader, a named mapper", () => {
  expect(kinds("pageResult")).toEqual(["return"]);
  expect(kinds("pageDestructured")).toEqual(["return"]);
  expect(kinds("pageOther")).toEqual([]);
  expect(kinds("localHelperTyped")).toEqual(["return"]);
  expect(kinds("localHelperUntyped")).toEqual(["unresolved"]);
  expect(kinds("localHelperOther")).toEqual([]);
  expect(kinds("localFunction")).toEqual(["return"]);
  expect(kinds("namedLoader")).toEqual(["return"]);
  expect(kinds("namedLoaderUntyped")).toEqual(["unresolved"]);
  expect(kinds("namedLoaderOther")).toEqual([]);
  expect(kinds("namedMapper")).toEqual(["return", "spread"]);
  expect(kinds("namedMapperProjection")).toEqual([]);
  expect(kinds("namedMapperOther")).toEqual([]);
  // Two hits: the rows go into a callback the scan cannot find, and what the map hands back may hold them.
  expect(kinds("namedMapperUnknown")).toEqual(["unresolved", "unresolved"]);
  expect(kinds("namedFlatMapper")).toEqual(["return"]);
  expect(kinds("namedPredicate")).toEqual(["unresolved"]);
});

test("a users row into a call the scan cannot follow is unresolved, and a call it can follow or knows to be harmless is not", () => {
  expect(kinds("responseJson")).toEqual(["unresolved"]);
  expect(kinds("namespaceUnknown")).toEqual(["unresolved"]);
  // The function hands the row back, so the call is a row. When it spreads it or passes it on, the call is unresolved too.
  expect(kinds("anyParameter")).toEqual(["return"]);
  expect(kinds("anyParameterSpread")).toEqual(["return", "unresolved"]);
  expect(kinds("anyParameterStore")).toEqual([]);
  expect(kinds("typedParameter")).toEqual([]);
  expect(kinds("rowIntoNew")).toEqual(["unresolved"]);
  expect(kinds("rowIntoMethod")).toEqual(["unresolved"]);
  expect(kinds("harmlessCalls")).toEqual([]);
});

test("an id is no row, a type that indexes a row is no row, and a held member and a helper's declared type say what they are", () => {
  // The id of a holder's row is an id: it goes into a call without making the call a row's.
  expect(kinds("idField")).toEqual([]);
  expect(kinds("idFieldRow")).toEqual(["unresolved"]);
  // Doc<"users">["_id"] is one field of a row. A parameter typed as the row itself is a row.
  expect(kinds("indexedType")).toEqual([]);
  expect(kinds("indexedTypeRow")).toEqual(["unresolved"]);
  // A member picked out of an object spelled out here is what that member is.
  expect(kinds("destructuredScalar")).toEqual([]);
  expect(kinds("destructuredRows")).toEqual(["unresolved"]);
  // A helper that declares what it hands back is taken at its word, for users as for any other table.
  expect(kinds("annotatedHelper")).toEqual([]);
  expect(kinds("annotatedHelperUsers")).toEqual(["return", "spread"]);
  // Two names that define each other: what one is must not depend on which of them the scan asks about first.
  // A row copied through six variables is still a row. Through sixteen, the scan gives up and says nothing.
  expect(kinds("longChain")).toEqual(["return", "spread"]);
  // What the deep end of a chain gave up on is not remembered for the near end: a5 is a row whichever is asked first.
  expect(kinds("chainThenShort")).toEqual(["spread"]);
  expect(kinds("cycleOrder")).toEqual(["return", "spread", "spread"]);
  expect(kinds("cycleOrderB")).toEqual(["return", "spread", "spread"]);
});

test("a function called deep inside an expression is followed, whatever wraps it, and two local functions that call each other are judged in any order", () => {
  for (const probe of ["deepCall", "deepCallNested", "deepCallWithRow", "deepNamespace", "deepMapper", "deepShared", "deepSharedTwice", "deepApiRef"]) expect({ probe, found: kinds(probe).includes("return") }).toEqual({ probe, found: true });
  expect(kinds("deepCallOther")).toEqual([]);
  // What a chain gave up on at the limit is not remembered: a read of the last copy does not hide the row itself.
  expect(kinds("testedCopy")).toEqual(["return"]);
  expect(kinds("localCycle")).toEqual(["return", "spread"]);
  expect(kinds("localCycleB")).toEqual(["return", "spread"]);
});

test("what stays silent is exactly what the header names, and nothing else is claimed", () => {
  for (const name of ["silentComputedKey", "silentHolderIntoCall", "silentHolderReceiver", "silentAnyValidator", "silentRunWithRow", "silentRunAfterRow", "silentPickFromHolder", "silentSink", "silentLongChain", "silentCalledInPlace", "silentPushIntoGroup", "silentPackageHelper", "silentPackageReader", "silentBuilderObject", "anyParameterStore", "silentFromAsync", "silentPickByKey", "silentInternalRow", "silentWholeDevices", "silentWholeShares", "silentWholeCommits", "silentWholeReplays", "silentWholeComments"]) {
    expect({ name, kinds: kinds(name) }).toEqual({ name, kinds: [] });
  }
});

test("a concat, allSettled, an alias of ctx.db, a registration without handler and a namespace import are followed", () => {
  expect(kinds("concatRows")).toEqual(["return"]);
  expect(kinds("allSettled")).toEqual(["return"]);
  expect(kinds("dbAlias")).toEqual(["return"]);
  expect(kinds("dbAliasQuery")).toEqual(["return"]);
  expect(kinds("dbAliasOther")).toEqual([]);
  expect(kinds("noHandlerKey")).toEqual(["return"]);
  expect(kinds("noHandlerKeyOther")).toEqual([]);
  expect(kinds("nsCall")).toEqual(["return"]);
  expect(kinds("nsCallOther")).toEqual([]);
  expect(kinds("reCall")).toEqual(["return"]);
});
