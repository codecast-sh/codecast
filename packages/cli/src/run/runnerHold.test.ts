/** The runner's own reading of the never-touch list answers as heldReason does, over every shape the file can have. */
import { afterEach, beforeEach, expect, test } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { isolateCodecastDir, type IsolatedCodecastDir } from "../test-helpers/codecastDir.js";
import { heldReason, treePolicyFile } from "../workspace/treePolicy.js";
import { runnerHeld } from "./runnerHold.js";

let state: IsolatedCodecastDir;
let home: string;
let savedHome: string | undefined;
beforeEach(() => {
  state = isolateCodecastDir();
  home = fs.mkdtempSync(path.join(os.tmpdir(), "runner-hold-"));
  savedHome = process.env.HOME;
  process.env.HOME = home;
  fs.mkdirSync(path.join(home, "real", "run"), { recursive: true });
  fs.symlinkSync(path.join(home, "real"), path.join(home, "link"));
});
afterEach(() => {
  if (savedHome === undefined) delete process.env.HOME;
  else process.env.HOME = savedHome;
  fs.rmSync(home, { recursive: true, force: true });
  state.restore();
});

const both = (root: string) => {
  const mine = runnerHeld({ fs, path, home, file: treePolicyFile() }, root);
  expect(mine).toBe(heldReason(root) !== null);
  return mine;
};

test("no list, and a list that is not a readable file", () => {
  const root = path.join(home, "real", "run");
  expect(both(root)).toBe(false);
  fs.mkdirSync(treePolicyFile());
  expect(both(root)).toBe(true);
});

test.each<[string, unknown, boolean]>([
  ["nothing held", { archive: { on: true, idle_days: 3 }, hold: { host: false, paths: [] } }, false],
  ["an empty object", {}, false],
  ["nulls", { archive: null, hold: null }, false],
  ["the host, with a reason", { hold: { host: "why" } }, true],
  ["the host, true", { hold: { host: true } }, true],
  ["the host, an empty reason", { hold: { host: "" } }, true],
  ["the host, a number", { hold: { host: 1 } }, true],
  ["the folder itself", { hold: { paths: ["~/real/run"] } }, true],
  ["a folder over it", { hold: { paths: ["~/real"] } }, true],
  ["a folder in it", { hold: { paths: [{ path: "~/real/run/runs/r1", reason: "why" }] } }, true],
  ["through a link", { hold: { paths: ["~/link/run"] } }, true],
  ["everything", { hold: { paths: ["/"] } }, true],
  ["another folder", { hold: { paths: ["~/real/runs", "~/other"] } }, false],
  ["a relative path", { hold: { paths: ["real/run"] } }, true],
  ["one bad entry among good ones", { hold: { paths: ["~/other", { path: 1 }] } }, true],
  ["an entry with an unknown key", { hold: { paths: [{ path: "~/other", why: "x" }] } }, true],
  ["a reason that is no text", { hold: { paths: [{ path: "~/other", reason: 1 }] } }, true],
  ["paths that are no list", { hold: { paths: "~/other" } }, true],
  ["an unknown key", { holds: {} }, true],
  ["an unknown key in hold", { hold: { hosts: true } }, true],
  ["an unknown key in archive", { archive: { days: 1 } }, true],
  ["archive.on that is no answer", { archive: { on: "yes" } }, true],
  ["too few days", { archive: { idle_days: 0 } }, true],
  ["a list for a file", [], true],
  ["null for a file", null, true],
])("%s", (_name, list, held) => {
  fs.writeFileSync(treePolicyFile(), JSON.stringify(list));
  expect(both(path.join(home, "real", "run"))).toBe(held);
});

test("text that is no JSON", () => {
  fs.writeFileSync(treePolicyFile(), "{ hold");
  expect(both(path.join(home, "real", "run"))).toBe(true);
});
