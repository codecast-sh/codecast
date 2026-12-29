import { expect, test } from "bun:test";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";

// A storage address opens for anyone who holds it, and a file's bytes are the
// file, so lib/storageUrl.ts alone turns a storage id into either: its refusal
// of closed pictures then holds for every reader. Take storageUrl(ctx, id) or
// storageBlob(ctx, id) from there. Naming getUrl in any other shape (an alias,
// a destructured method, a call on a renamed ctx) fails too.

const sources = readdirSync(import.meta.dir, { recursive: true })
  .map(String)
  .filter((f) => f.endsWith(".ts") && !f.startsWith("_generated") && !/\.(test|testkit|testing)\.ts$/.test(f))
  .map((f) => [f, readFileSync(join(import.meta.dir, f), "utf8").replace(/^\s*(\/\/|\*|\/\*).*$/gm, "")] as const);
const naming = (pattern: RegExp) => sources.filter(([, text]) => pattern.test(text)).map(([f]) => f).sort();

test("only lib/storageUrl.ts turns a storage id into an address", () => {
  expect(naming(/\bgetUrl\b/)).toEqual([
    "lib/legacyImages.ts", // an operator's clean-up by storage uuid; it answers with counts, never an address
    "lib/storageUrl.ts",
  ]);
});

test("only lib/storageUrl.ts and the checked route read a stored file", () => {
  expect(naming(/\bstorage\??\s*\.get\b|\{[^}]*\bget\b[^}]*\}\s*=\s*\w+\.storage\b/)).toEqual([
    "closedPictures.ts", // the route that checks who asks
    "lib/storageUrl.ts",
  ]);
});

test("the unchecked readers serve only files the server stored itself", () => {
  expect(naming(/\bownFile(Url|Blob)\b/)).toEqual([
    "artifactsHttp.ts", // pages and their files: stored by the publish action, or an upload proven by its artifact_uploads row
    "images.ts", // a page's own HTML
    "lib/storageUrl.ts",
    "liveArtifacts.ts", // snapshots, stored by the action that folds them
    "mcpHttp.ts", // a page's own text
    "replayIssues.ts", // the export just stored
    "roleIcons.ts", // the sheet and preview just drawn
  ]);
});
