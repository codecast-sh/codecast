import { afterEach, expect, test } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { githubJson } from "./installRelease.js";

const env = { ...process.env };
afterEach(() => { process.env.PATH = env.PATH; if (env.GITHUB_TOKEN === undefined) delete process.env.GITHUB_TOKEN; else process.env.GITHUB_TOKEN = env.GITHUB_TOKEN; });

test("the GitHub token reaches curl on stdin, never in its arguments", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "gh-json-"));
  fs.writeFileSync(path.join(dir, "curl"), `#!/bin/sh\nprintf '%s\\n' "$@" > '${dir}/argv'\ncat > '${dir}/stdin'\necho '{"ok":1}'\n`, { mode: 0o755 });
  process.env.PATH = `${dir}:${env.PATH}`;
  process.env.GITHUB_TOKEN = "invented-token";
  expect(githubJson("https://api.example.test/x")).toEqual({ ok: 1 });
  expect(fs.readFileSync(path.join(dir, "argv"), "utf8")).not.toContain("invented-token");
  expect(fs.readFileSync(path.join(dir, "stdin"), "utf8")).toBe('header = "Authorization: Bearer invented-token"\n');
  fs.rmSync(dir, { recursive: true, force: true });
});
