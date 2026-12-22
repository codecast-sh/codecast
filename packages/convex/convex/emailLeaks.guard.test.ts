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
//   - destructures one: `const { email } = user`, or by assignment: `({ email } = user)`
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
// flagged as `unresolved`, not passed.
// Every function with such a hit must be on ALLOWED (emailLeaks.allowlist.testkit.ts)
// with the exact count and a reason, so a new read fails here until it goes through
// the helper or is argued onto the list, and a second read in a listed function
// fails too. A read that went away fails as well, so the list only shrinks. The
// entries marked `next` were what the labels part of #602 still had to move: there are none now.
//
// What it cannot see: an address copied into a local with another name and then
// passed on (`const e = row.email` is a read, and is caught there; what `e` reaches
// is not followed), an address spelled by a computed key or built from parts, and
// narrowing it does not understand (`"error" in access` leaves `access` a maybe-row).
// It runs no type checker, because a program over this folder takes two minutes and
// 6 GB. The price is over-reporting, never silence: those places are listed with a
// reason read by hand.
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
for (const [i, code] of Object.values(READS).entries()) PROBES[`read${i}`] = stmt(code);
Object.assign(PROBES, {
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
  okHelper: `${HEAD}declare const emailFor: (a: unknown, b: unknown) => string | null; declare const viewer: unknown;\nexport const f = query({ args: { id: v.id("users") }, handler: async (ctx, args) => {\nconst user = await ctx.db.get(args.id);\nreturn { email: emailFor(user, viewer) };\n} });\n`,
  okName: fn("const user = await ctx.db.get(args.id);\nreturn { name: user?.name ?? user?.github_username };"),
  twoFields: stmt("const a = { a: row.email, b: member.email };"),
  okWrite: stmt("row.email = x;"),
  okComment: stmt("// user.email\nconst a = 'user.email';"),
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

test("the helpers in packages/shared are scanned, under their own keys", () => {
  expect([...FOUND.keys()].some((k) => k.startsWith("shared/chat/handles.ts:"))).toBe(true);
  expect([...FOUND.keys()].every((k) => !k.startsWith("../"))).toBe(true);
});

test("a public function that returns a users row is found, whatever the id or the variable is called", () => {
  for (const probe of [
    "returnGetByArg", "returnGetByTypedId", "returnGetByRowField", "returnGetByRowFieldOne", "returnVariable", "returnQueryUsers",
    "returnFiltered", "returnFirst", "returnInObject", "returnInList", "returnConditional", "returnAction",
  ]) expect({ probe, kinds: kinds(probe) }).toEqual({ probe, kinds: ["return"] });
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
