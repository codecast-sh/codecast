import { describe, expect, test } from "bun:test";
import { readdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";

// While a person hides their address their stored name never spells one (lib/personNaming `spellsAddress`, `settleName`).
// The rule sits at the writers, so this reads the source of every convex module and lists them: every insert into `users`,
// every patch of a user that sets `name`, and every patch of a user's address or handle. A new one fails here until it is listed with
// the way it keeps the rule. It cannot see which table a patch's id belongs to. A write of `name` is found by its target
// (a name that says it is a person), so one through a target called `row` or `doc`, through a helper that takes the id, or
// through a document built elsewhere is the thing a reviewer reads for. A write of an address or a handle is found by the
// fields only `users` has (`alternate_emails`, `github_username`, `hide_email`, `username`), whatever its target is called,
// and by a target that says it is a person for `email`, which other tables hold too. The runtime tests in
// hideEmail.nameWriters.test.ts run each writer listed here.

function sources(dir: string, out: string[] = []): string[] {
  for (const name of readdirSync(dir)) {
    if (name === "_generated" || name === "node_modules") continue;
    const abs = join(dir, name);
    if (statSync(abs).isDirectory()) sources(abs, out);
    else if (/\.ts$/.test(name) && !/\.(test|testing|testkit)\./.test(name)) out.push(abs);
  }
  return out;
}

type Call = { first: string; rest: string };
function calls(src: string): Call[] {
  const out: Call[] = [];
  const re = /\.(patch|replace)\(/g;
  let m: RegExpExecArray | null;
  while ((m = re.exec(src))) {
    let depth = 1;
    let i = re.lastIndex;
    while (i < src.length && depth) {
      const c = src[i];
      if (c === "(" || c === "{" || c === "[") depth++;
      else if (c === ")" || c === "}" || c === "]") depth--;
      i++;
    }
    const body = src.slice(re.lastIndex, i - 1);
    let d = 0;
    let cut = -1;
    for (let j = 0; j < body.length; j++) {
      const c = body[j];
      if (c === "(" || c === "{" || c === "[") d++;
      else if (c === ")" || c === "}" || c === "]") d--;
      else if (c === "," && d === 0) { cut = j; break; }
    }
    if (cut >= 0) out.push({ first: body.slice(0, cut).trim(), rest: body.slice(cut + 1).trim() });
  }
  return out;
}

const PERSON = /user|^me$|viewer|caller|person|member|owner|author|^u\b|bot/i;
const dir = import.meta.dir;
const files = sources(dir).map((abs) => ({ rel: abs.slice(dir.length + 1), src: readFileSync(abs, "utf8") }));
const count = (rows: string[]) => rows.reduce<Record<string, number>>((o, r) => ({ ...o, [r]: (o[r] ?? 0) + 1 }), {});

describe("every writer of a person's name keeps it from spelling their address while they hide it", () => {
  test("an insert into users is a bot or a new person who has not hidden anything", () => {
    const found = files.flatMap((f) => [...f.src.matchAll(/\.insert\(\s*["'`]users["'`]/g)].map(() => f.rel));
    expect(count(found)).toEqual({
      "anchors.ts": 1, // a bot (is_bot): no address, never hides one
      "slackSync.ts": 2, // the Slack bridge and a Slack person's shadow user (is_bot): no address
      "teams.ts": 1, // a new person made by the GitHub org sync: the setting is absent at creation, its name is the GitHub login
    });
  });

  test("a patch of a user that sets the name is the profile save, a bot, or the settling itself", () => {
    const found: string[] = [];
    for (const f of files) for (const c of calls(f.src)) {
      if (!PERSON.test(c.first)) continue;
      const ident = /^[A-Za-z_$][\w$]*$/.test(c.rest) ? c.rest : null;
      const direct = /(^|[{,\s])name\s*[:,}]/.test(c.rest);
      const viaIdent = ident !== null && new RegExp(`\\b${ident}\\.name\\s*=`).test(f.src);
      if (direct || viaIdent) found.push(`${f.rel}: ${c.first}`);
    }
    expect(count(found)).toEqual({
      "anchors.ts: anchor.bot_user_id as Id<\"users\">": 1, // a bot's own name (is_bot): no address
      "lib/personNaming.ts: userId": 2, // settleName: the rule itself, and putting back the name it replaced
      "users.ts: userId": 4, // updateProfile (refuses first) and the settings patches that share its identifier
      "users.ts: result.userId": 1, // the CLI sync-settings patch, which shares the identifier and sets no name
    });
  });

  test("the profile save and the handle claim refuse before they write, and every write that can make the name spell one settles it after", () => {
    const users = files.find((f) => f.rel === "users.ts")!.src;
    const save = users.slice(users.indexOf("export const updateProfile"), users.indexOf("await ctx.db.patch(userId, updateData);", users.indexOf("export const updateProfile")));
    expect(save).toMatch(/args\.name !== undefined && refusesName\(.*args\.name\)\) \{\n\s+throw new Error\("While your email is hidden/);
    const claim = users.slice(users.indexOf("export const claimUsername"));
    expect(claim.slice(0, claim.indexOf("\n});"))).toMatch(/if \(refusesName\(.*username\)\) throw new Error\("While your email is hidden[^\n]*\n\s+await ctx\.db\.patch\(me, \{ username \}\);\n\s+await settleName\(ctx, me\);/);
    const privacy = users.slice(users.indexOf("export const updatePrivacySettings"));
    expect(privacy.slice(0, privacy.indexOf("\n});"))).toMatch(/await ctx\.db\.patch\(userId, updateData\);\n[^\n]*\n[^\n]*\n\s+const name = await settleName\(ctx, userId\);\n\s+return \{ name, name_changed: name !== before \};/);
    expect(users).toMatch(/alternate_emails: \[\.\.\.mine, email\] \}\);\n\s+await settleName\(ctx, userId\);/);
    expect(files.find((f) => f.rel === "accountEmail.ts")!.src).toMatch(/alternate_emails: others \}\);\n\s+await settleName\(ctx, user\._id\);/);
    // A sign-in (and a GitHub link, which signs in) fills fields from the provider, in a callback of the auth library that this module hooks.
    expect(files.find((f) => f.rel === "auth.ts")!.src).toMatch(/async onUserUpdated[\s\S]*await settleName\(ctx, userId\)/);
  });

  test("an address or a handle is written to a user only where the name is settled after", () => {
    const found: string[] = [];
    for (const f of files) for (const c of calls(f.src)) if ((/\b(alternate_emails|username|github_username|hide_email)\b/.test(c.rest) || (PERSON.test(c.first) && /\bemail\b/.test(c.rest))) && !/providerAccountId/.test(c.rest)) found.push(`${f.rel}: ${c.first}`);
    expect(count(found)).toEqual({
      "accountEmail.ts: user._id": 1, // moving the account (settles)
      "githubWebhooks.ts: existing._id": 1, // a commit row, named by the commit author's GitHub username (no users row)
      "users.ts: me": 1, // the handle claim (refuses a handle that spells an address, then settles)
      "users.ts: userId": 3, // adding another address (settles), removing one and unlinking GitHub (neither can make a name spell one)
    });
  });
});
