import { describe, expect, test } from "bun:test";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";

// A feature that acts as the person on GitHub reads their token through
// githubTokenFor (shared/contracts/githubScopes), which answers null for a token
// that lacks the scope. A raw read of a user row's `github_access_token` skips
// that check, so a basic-only token would pass for a wide one. Reads of an
// action's own `args.github_access_token` or a result's are not user rows.
//
// Three shapes of raw read: `user.github_access_token` (also `user?.`),
// `user["github_access_token"]`, and a destructure
// (`const { github_access_token } = user`, renamed or not, from any expression
// that is not `args` or a `result`). The `?` of an optional chain sits inside
// each lookbehind, so `args?.github_access_token` is not a user row either.
const NOT_A_USER_ROW = "(?:args|result)";
const RAW_USER_READ = new RegExp(
  [
    `(?<!${NOT_A_USER_ROW}\\??)\\??\\.github_access_token\\b`,
    `(?<!${NOT_A_USER_ROW}(?:\\?\\.)?)\\[\\s*["'\`]github_access_token["'\`]\\s*\\]`,
    `\\{[^{}]*\\bgithub_access_token\\b[^{}]*\\}\\s*=(?![=>])(?!\\s*${NOT_A_USER_ROW}\\b)`,
  ].join("|"),
  "g",
);
export const rawUserReads = (source: string) => source.match(RAW_USER_READ) ?? [];

// The reads that stay, by file and the most each may hold. Every entry is a
// ceiling: a file found with more reads fails, and so does a file not listed.
// githubApi: the revoked-token check compares the stored token with the one that
// failed. users: the destructure that strips the token from the row
// getCurrentUser returns, so no client sees it. githubWebhooks: the team
// fallback that reads a teammate's token (teamMemberGithubToken) and the
// session-owner loop beside it in matchPRToConversation. The change that stops
// using a teammate's token removes them (it is open as #618), so a ceiling lets
// either of the two land first without turning main red. Whichever lands second
// drops the githubWebhooks.ts entry.
const ALLOWED: Record<string, number> = { "githubApi.ts": 1, "users.ts": 1, "githubWebhooks.ts": 4 };

test("every read of a user's GitHub token goes through githubTokenFor", () => {
  const found: Record<string, number> = {};
  for (const file of readdirSync(import.meta.dir, { recursive: true }) as string[]) {
    if (!file.endsWith(".ts") || /\.(test|d)\.ts$/.test(file) || file.startsWith("_generated")) continue;
    const n = rawUserReads(readFileSync(join(import.meta.dir, file), "utf8")).length;
    if (n) found[file] = n;
  }
  const outside = Object.keys(found).filter((file) => !(file in ALLOWED));
  expect(outside).toEqual([]);
  for (const [file, n] of Object.entries(found)) expect(n).toBeLessThanOrEqual(ALLOWED[file]);
});

describe("the matcher", () => {
  const hits = (src: string) => rawUserReads(src).length;
  test("catches the property, optional, destructure and bracket reads of a user row", () => {
    expect(hits("const t = user.github_access_token;")).toBe(1);
    expect(hits("const t = user?.github_access_token;")).toBe(1);
    expect(hits("const { github_access_token } = user;")).toBe(1);
    expect(hits("const { github_access_token: t } = await ctx.db.get(id);")).toBe(1);
    expect(hits("const {\n  name,\n  github_access_token: token,\n  ...rest\n} = user;")).toBe(1);
    expect(hits('const t = user["github_access_token"];')).toBe(1);
    expect(hits("const t = user?.['github_access_token'];")).toBe(1);
  });
  test("leaves an action's own args and a result alone", () => {
    expect(hits("use(args.github_access_token)")).toBe(0);
    expect(hits("use(args?.github_access_token)")).toBe(0);
    expect(hits("use(result.github_access_token)")).toBe(0);
    expect(hits("use(result?.github_access_token)")).toBe(0);
    expect(hits('use(args["github_access_token"])')).toBe(0);
    expect(hits("const { github_access_token } = args;")).toBe(0);
    expect(hits("const { github_access_token: t } = result;")).toBe(0);
  });
  test("does not read a type, a parameter or an object literal as a read", () => {
    expect(hits("handler: async (ctx, { github_access_token }) => {}")).toBe(0);
    expect(hits("const x = { github_access_token: token, name };")).toBe(0);
    expect(hits("args: { github_access_token: v.string() },")).toBe(0);
  });
});
