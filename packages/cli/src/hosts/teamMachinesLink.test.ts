// ct-106892: the CLI tells people "Settings → Team → Machines" as bare prose,
// and agents copy that wording into chat, where it is text nobody can click.
// Every place the CLI points a person at Team → Machines also prints the
// address that opens it (/settings/team#machines), so a reader in a terminal
// or an agent quoting the line can hand over a link.
import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";

test("every CLI pointer to Settings → Team → Machines carries the /settings/team#machines address", () => {
  const src = readFileSync(join(import.meta.dir, "team.ts"), "utf8").split("\n");
  const pointers = src.map((line, i) => ({ line, n: i + 1 })).filter(({ line }) => /Team\s*→\s*Machines/.test(line));
  const bare = pointers.filter(({ line }) => !line.includes("settings/team") && !/\$\{[^}]*(url|link|href|address)/i.test(line));
  expect(bare.map(({ n, line }) => `team.ts:${n}: ${line.trim()}`)).toEqual([]);
});
