import { afterAll, beforeAll, expect, test } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { isClaudeTranscriptOf } from "./claudeConfigDirs.js";

const home = fs.mkdtempSync(path.join(os.tmpdir(), "transcript-of-"));
const id = "11111111-2222-4333-8444-555555555555";
const project = path.join(home, ".claude", "projects", "-w");
const outside = path.join(home, "elsewhere");
beforeAll(() => {
  for (const d of [project, outside]) fs.mkdirSync(d, { recursive: true });
  for (const d of [project, outside]) fs.writeFileSync(path.join(d, `${id}.jsonl`), "{}\n");
});
afterAll(() => fs.rmSync(home, { recursive: true, force: true }));
const of = (file: string, session = id) => isClaudeTranscriptOf(file, session, home);

test("a session's transcript in a projects folder is its own, written yet or not", () => {
  expect(of(path.join(project, `${id}.jsonl`))).toBe(true);
  expect(of(path.join(project, "later.jsonl"), "later")).toBe(true);
});

test("the right name outside every projects folder is not", () => {
  expect(of(path.join(outside, `${id}.jsonl`))).toBe(false);
  expect(of(path.join(project, "..", "..", "..", "elsewhere", `${id}.jsonl`))).toBe(false);
  expect(of(`${id}.jsonl`)).toBe(false);
});

test("another session's file is not", () => {
  expect(of(path.join(project, `${id}.jsonl`), "other")).toBe(false);
});

test("a link that leaves the projects folder is judged by where it leads", () => {
  fs.symlinkSync(outside, path.join(home, ".claude", "projects", "-link"));
  fs.symlinkSync(path.join(outside, `${id}.jsonl`), path.join(project, "linked.jsonl"));
  expect(of(path.join(home, ".claude", "projects", "-link", `${id}.jsonl`))).toBe(false);
  expect(of(path.join(project, "linked.jsonl"), "linked")).toBe(false);
});
