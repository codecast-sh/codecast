// convex/_generated/api.d.ts names every module the backend pushes, no more and no fewer. Without this it fell 112
// modules behind: a landing never commits what its release generates, and nothing else asked for the file.
import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { API_FILE, generatedApi } from "./generated-api";

const FIX = "Run this from the repository's top and commit the file with the change: bun packages/convex/scripts/generated-api.ts";

test("_generated/api.d.ts names the backend's modules as they are", async () => {
  const [now, committed] = [await generatedApi(), readFileSync(API_FILE, "utf8")];
  if (now === committed) return;
  const modules = (text: string) => new Set([...text.matchAll(/^import type \* as \S+ from "\.\.\/(.+)\.js";$/gm)].map((m) => m[1]!));
  const [wants, has] = [modules(now), modules(committed)];
  const names = (label: string, list: string[]) => (list.length ? [`${label}: ${list.slice(0, 10).join(", ")}${list.length > 10 ? ` and ${list.length - 10} more` : ""}.`] : []);
  const why = [...names("Missing from it", [...wants].filter((m) => !has.has(m))), ...names("No longer a module", [...has].filter((m) => !wants.has(m)))];
  expect.unreachable([`packages/convex/convex/_generated/api.d.ts is out of date. ${why.join(" ") || "Its order or wording differs."}`, FIX].join("\n"));
});
