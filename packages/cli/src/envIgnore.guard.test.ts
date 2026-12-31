// The repository's .gitignore keeps every .env file out, in every folder, except the tracked templates and public build settings.
import { expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import * as path from "node:path";

const root = path.resolve(import.meta.dir, "../../..");
const ignored = (files: string[]) => spawnSync("git", ["-C", root, "check-ignore", "--no-index", "--stdin"], { encoding: "utf-8", input: files.join("\n") }).stdout.split("\n").filter(Boolean);

test("a new .env file is ignored wherever it is", () => {
  const files = [".env", ".env.local", ".env.staging", ".envrc", "packages/web/.env.production", "packages/web/.env.preview", "packages/cli/src/.env.test", "infra/new/.env.local.old", "docs/.env"];
  expect(ignored(files)).toEqual(files);
});

test("no tracked .env file is", () => {
  const tracked = spawnSync("git", ["-C", root, "ls-files", "--", ":(glob)**/.env*"], { encoding: "utf-8" }).stdout.split("\n").filter(Boolean);
  expect(tracked.length).toBeGreaterThan(0);
  expect(ignored(tracked)).toEqual([]);
});
