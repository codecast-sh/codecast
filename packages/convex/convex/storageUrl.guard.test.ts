import { expect, test } from "bun:test";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";

// A storage address opens for anyone who holds it, so lib/storageUrl.ts alone
// turns a storage id into one: a rule about who may have an address then holds
// for every reader. Take storageUrl(ctx, id) from there. Naming getUrl in any
// other shape (an alias, a destructured method, a call on a renamed ctx) fails too.

const ALLOWED: Record<string, string> = {
  "lib/storageUrl.ts": "the one place",
  "lib/legacyImages.ts": "an operator's clean-up by storage uuid; it answers with counts, never an address",
};

test("only lib/storageUrl.ts turns a storage id into an address", () => {
  const naming = readdirSync(import.meta.dir, { recursive: true })
    .map(String)
    .filter((f) => f.endsWith(".ts") && !f.startsWith("_generated") && !/\.(test|testkit|testing)\.ts$/.test(f))
    .filter((f) => /\bgetUrl\b/.test(readFileSync(join(import.meta.dir, f), "utf8").replace(/^\s*(\/\/|\*|\/\*).*$/gm, "")));
  expect(naming.sort()).toEqual(Object.keys(ALLOWED).sort());
});
