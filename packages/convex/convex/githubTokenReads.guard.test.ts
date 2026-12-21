import { expect, test } from "bun:test";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";

// A feature that acts as the person on GitHub reads their token through
// githubTokenFor (shared/contracts/githubScopes), which answers null for a token
// that lacks the scope. A raw read of a user row's `github_access_token` skips
// that check, so a basic-only token would pass for a wide one. Reads of an
// action's own `args.github_access_token` or a result's are not user rows.
const RAW_USER_READ = /(?<!args)(?<!result)\??\.github_access_token\b/g;

// The reads that stay, by file and how many. githubApi: the revoked-token check
// compares the stored token with the one that failed. githubWebhooks: the team
// fallback that reads a teammate's token (teamMemberGithubToken) and the
// session-owner loop beside it in matchPRToConversation, which the change that
// stops using a teammate's token removes.
const ALLOWED: Record<string, number> = { "githubApi.ts": 1, "githubWebhooks.ts": 4 };

test("every read of a user's GitHub token goes through githubTokenFor", () => {
  const found: Record<string, number> = {};
  for (const file of readdirSync(import.meta.dir, { recursive: true }) as string[]) {
    if (!file.endsWith(".ts") || /\.(test|d)\.ts$/.test(file) || file.startsWith("_generated")) continue;
    const n = (readFileSync(join(import.meta.dir, file), "utf8").match(RAW_USER_READ) ?? []).length;
    if (n) found[file] = n;
  }
  expect(found).toEqual(ALLOWED);
});
