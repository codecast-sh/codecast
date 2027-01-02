// Every reader of a secret goes through the Vault's judge (docs/architecture/
// vault.md, Access › Enforcement).
//
// A restricted secret opens only to the people its access names, and the
// judge (lib/secretAccess.ts vaultAccessFor / findSecret's `need`) is the one
// place that decides it. A module that queries the secrets tables or turns an
// argument into a secret id can hand out a value or a name without asking, so
// each one is listed here with what keeps it judged. A new reader fails this
// test until it is routed through findSecret or the judge and added below.
//
// It reads source, so it sees a table query or an id made from an argument. A
// `ctx.db.get` of a secret id taken from another row (an approval, an event, a
// decision) is not caught here: those modules are covered by the access tests.

import { expect, test } from "bun:test";
import { readFileSync, readdirSync, statSync } from "node:fs";
import { join, relative } from "node:path";

const here = import.meta.dir;

/** Every non-test module under convex/, comments stripped, so prose never counts as code. */
function modules(dir = here): Array<{ file: string; src: string }> {
  const out: Array<{ file: string; src: string }> = [];
  for (const name of readdirSync(dir)) {
    const path = join(dir, name);
    if (name === "_generated" || name === "node_modules") continue;
    if (statSync(path).isDirectory()) out.push(...modules(path));
    else if (name.endsWith(".ts") && !name.includes(".test.") && !name.includes(".testkit.")) {
      out.push({ file: relative(here, path), src: readFileSync(path, "utf8").replace(/\/\*[\s\S]*?\*\//g, "").replace(/\/\/[^\n]*/g, "") });
    }
  }
  return out;
}

const READS = /query\(\s*"(secrets|secret_values|secret_versions)"\s*\)|normalizeId\(\s*"(secrets|secret_values|secret_versions)"/;

/** Each module allowed to read the secrets tables, and what keeps the read judged. */
const JUDGED: Record<string, string> = {
  "secrets.ts": "findSecret takes a required need; list/show/events/reads judge every row by role",
  "vaultAccess.ts": "setAccess and the access queries judge manage or the admin override",
  "lib/secretAccessWrites.ts": "internal to access changes: exposure marks and the redaction feed's people",
  "lib/secretFeed.ts": "the redaction feed's rows, judged by role in feedRow; liveVersions serves callers that judged first",
  "lib/secretVersionPurge.ts": "the scheduled purge of old versions: deletes or marks them, returns a count and no name or value",
  "secretDigests.ts": "skips restricted rows",
  "signinAutofill.ts": "skips restricted rows",
  "passkeys.ts": "presenceSubject judges the role the action needs",
  "mcpServers.ts": "its own key entries (managed_by mcp_server), never a person's secret",
  "accountNotice.ts": "counts entries and their use per person for the one-time account mail; internal queries, no entry's value, name or id leaves",
  "lib/teamMembershipEnd.ts": "whether the team has a restricted secret, to run the Vault's leave work; no value or name leaves",
};

test("every module that reads the secrets tables is one the judge covers", () => {
  const readers = modules().filter(({ src }) => READS.test(src)).map(({ file }) => file).sort();
  expect(readers).toEqual(Object.keys(JUDGED).sort());
}, 120_000);
