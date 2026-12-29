// convex/_generated/api.d.ts names every module the backend pushes, no more and no fewer. Without this it fell 112
// modules behind: a landing never commits what its release generates, and nothing else asked for the file.
import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { API_FILE, generatedApi } from "./generated-api";

test("_generated/api.d.ts is what Convex's codegen writes for the modules here; to fix it, run: bun packages/convex/scripts/generated-api.ts", async () => {
  const [now, committed] = [await generatedApi(), readFileSync(API_FILE, "utf8")].map((text) => text.split("\n"));
  const [has, wants] = [new Set(committed), new Set(now)];
  expect({ missing: now.filter((l) => !has.has(l)), left: committed.filter((l) => !wants.has(l)) }).toEqual({ missing: [], left: [] });
  expect(committed.join("\n") === now.join("\n")).toBe(true);
});
