import { expect, test } from "bun:test";
import { readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";

// Production permissions belong to people. Stored role identities remain readable,
// but no deploy path may consult a role or its grants to authorize work.
const forbidden = /\b(?:roleForSession|holdsPauseAuthority|releaseCaptainOf|deployGrantOf|deployAllowance|liveRoleByHandle)\b|\.query\(["']org_roles["']\)|\.authority\b/;
const files = readdirSync(import.meta.dir).filter((name) =>
  /^deploy.*\.ts$/.test(name) && !/\.(?:test|testkit)\.ts$/.test(name),
);
files.push("teamCliFloor.ts");

test("deploy paths never authorize a role", () => {
  for (const file of files) {
    expect({ file, readsRoleAuthority: forbidden.test(readFileSync(join(import.meta.dir, file), "utf8")) })
      .toEqual({ file, readsRoleAuthority: false });
  }
});

test("the guard detects role lookups and grants", () => {
  for (const source of [
    "await roleForSession(ctx, user, session)",
    "holdsPauseAuthority(role, now)",
    "deployAllowance(role, now)",
    "ctx.db.query('org_roles')",
    "role.authority.some(grant => grant.id === 'deploy')",
  ]) expect(forbidden.test(source)).toBe(true);
});
