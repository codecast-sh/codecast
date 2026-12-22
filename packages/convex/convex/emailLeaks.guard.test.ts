// ANOTHER PERSON'S EMAIL REACHES A CLIENT ONLY THROUGH lib/personNaming.ts.
//
// A person can hide their email (users.hide_email). The setting holds only if no
// function hands out someone else's address except through `emailFor` and
// `personNameFor`, which are the one place that reads the setting. This guard
// parses every source file (emailLeaks.scan.testkit.ts, on the TypeScript syntax
// tree, so the name of the receiver does not matter) and finds every place a
// function:
//   - reads an address: `.email` off anything (`user!.email`, `row.email`,
//     `member.user.email`, `(await ctx.db.get(id))?.email`, `byId.get(id)?.email`,
//     `x ? x.email : null`, `{ email: m.email }` in a map), `["email"]`, or
//     `alternate_emails`
//   - destructures one: `const { email } = user`
//   - spreads a users row: `{ ...user }`
//   - returns a whole users row from a public query, mutation or action
// Every function with such a read must be on ALLOWED (emailLeaks.allowlist.testkit.ts)
// with the exact count and a reason, so a new read fails here until it goes through
// the helper or is argued onto the list, and a second read in a listed function
// fails too. A read that went away fails as well, so the list only shrinks. The
// entries marked `next` are what the surfaces PR of #602 still has to move.
//
// What it cannot see: an address copied into a local with another name and then
// passed on (`const e = row.email` is a read, and is caught there; what `e` reaches
// is not followed), and a users row held in a variable named otherwise than the
// receiver list and not got as one (`ctx.db.get(<a person's id>)`, `query("users")`).
import { expect, test } from "bun:test";
import { ALLOWED, type Allowed } from "./emailLeaks.allowlist.testkit";
import { hitsIn, scanSources, type HitKind } from "./emailLeaks.scan.testkit";

// One scan for every test in this file: parsing the tree is the cost, and it is paid at load.
const FOUND = scanSources();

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

test("every entry says why it is allowed", () => {
  expect([...ALLOWED].filter(([, a]) => !a.why.trim() || a.n < 1).map(([k]) => k)).toEqual([]);
});

const kinds = (src: string): HitKind[] => hitsIn(src).map((h) => h.kind);
const q = (body: string) => `export const q = query({ handler: async (ctx, args) => {\n${body}\n} });\n`;

test("the scan finds every shape the guard exists for", () => {
  const reads: Record<string, string> = {
    "a field off a person": "export const q = query({ handler: async () => ({ email: user.email }) });",
    "a non-null receiver": "const a = user!.email;",
    "a receiver not named like a person": "const a = row.email;",
    "a nested receiver": "const a = member.user.email;",
    "an awaited get": "const a = (await ctx.db.get(id))?.email;",
    "a map lookup": "const a = byId.get(id)?.email;",
    "a conditional": "const a = { email: x ? x.email : null };",
    "a mapped row": "const a = rows.map((m) => ({ email: m.email }));",
    "an element access": 'const a = user["email"];',
    "the alternate addresses": "const a = user.alternate_emails;",
    "a name fallback": "const a = { name: user.name ? user.name : user.email };",
    "a name fallback with ||": "const a = user.name || user.email;",
    "the part before the @": 'const a = u.email.split("@")[0];',
  };
  for (const [what, src] of Object.entries(reads)) expect({ what, kinds: kinds(src) }).toEqual({ what, kinds: ["read"] });
  expect(kinds("const { email } = user;")).toEqual(["destructure"]);
  expect(kinds("const { name, email: address } = row;")).toEqual(["destructure"]);
  expect(kinds("const f = ({ email }) => email;")).toEqual(["destructure"]);
});

test("the scan finds a spread or a direct return of a users row", () => {
  expect(kinds("const a = { ...user, extra: 1 };")).toEqual(["spread"]);
  expect(kinds("const a = { ...(await ctx.db.get(args.user_id)) };")).toEqual(["spread"]);
  expect(kinds(q("return await ctx.db.get(args.userId);"))).toEqual(["return"]);
  expect(kinds(q("const u = await ctx.db.get(userId);\nreturn u;"))).toEqual(["return"]);
  expect(kinds(q('return await ctx.db.query("users").collect();'))).toEqual(["return"]);
  expect(kinds(q("const user = await ctx.db.get(id);\nreturn { ok: true, user };"))).toEqual(["return"]);
  expect(kinds(q("const me = await ctx.db.get(ownerId);\nreturn me ? me : null;"))).toEqual(["return"]);
  expect(kinds("export const q = query({ handler: async (ctx) => ctx.db.get(userId) });")).toEqual(["return"]);
});

test("the scan passes a read through the helper and what is not a read", () => {
  expect(kinds("export const q = query({ handler: async () => ({ email: emailFor(user, viewer) }) });")).toEqual([]);
  expect(kinds("const a = personNameFor(user, viewer);")).toEqual([]);
  expect(kinds("row.email = value;")).toEqual([]); // a write
  expect(kinds("// user.email\nconst a = 'user.email';")).toEqual([]); // a comment, a string
  expect(kinds("const a = user.name ?? user.github_username;")).toEqual([]);
  // Not a users row, or not public: nothing to flag.
  expect(kinds(q("return await ctx.db.get(args.taskId);"))).toEqual([]);
  expect(kinds("export const q = internalQuery({ handler: async (ctx) => ctx.db.get(userId) });")).toEqual([]);
});

test("a second read in a listed function, an unlisted one, and a stale entry all fail", () => {
  const allowed = new Map<string, Allowed>([["a.ts:f", { n: 1, kind: "next", why: "x" }]]);
  expect(problems(new Map([["a.ts:f", 1]]), allowed)).toEqual({ unlisted: [], over: [], stale: [] });
  expect(problems(new Map([["a.ts:f", 2]]), allowed).over).toHaveLength(1);
  expect(problems(new Map([["a.ts:f", 1], ["a.ts:g", 1]]), allowed).unlisted).toHaveLength(1);
  expect(problems(new Map(), allowed).stale).toHaveLength(1);
  // The same read counted per unit: two fields in one function are two.
  const two = "export const f = query({ handler: async () => ({ a: user.email, b: owner.email }) });";
  expect(hitsIn(two)).toHaveLength(2);
});
