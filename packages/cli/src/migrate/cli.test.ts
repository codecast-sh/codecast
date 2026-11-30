import { afterAll, describe, expect, test } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { moveArgs } from "./cli";

const home = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "migrate-move-")));
const sit = path.join(home, "code", "sit");
fs.mkdirSync(sit, { recursive: true });
fs.writeFileSync(path.join(sit, "README.md"), "");
fs.symlinkSync(sit, path.join(home, "sit-link"));
afterAll(() => fs.rmSync(home, { recursive: true, force: true }));

const inSession = { HOME: home, CLAUDE_CODE_SESSION_ID: "5b99d522-03f9-458e-ba1b-5fe15831787d" };
const personShell = { HOME: home };

describe("cast migrate move arguments", () => {
  test("exactly one of --to and --dir", () => {
    expect(moveArgs("jx70y7r", {}, home, inSession)).toEqual({ error: expect.stringContaining("exactly one destination") });
    expect(moveArgs("jx70y7r", { to: "mac", dir: sit }, home, inSession)).toEqual({ error: expect.stringContaining("exactly one destination") });
  });

  test("--dir defaults to the session this shell runs in; a person's shell must name it", () => {
    expect(moveArgs(undefined, { dir: "~/code/sit" }, home, inSession)).toEqual({ session: inSession.CLAUDE_CODE_SESSION_ID, dir: sit });
    expect(moveArgs("jx70y7r", { dir: sit }, home, inSession)).toEqual({ session: "jx70y7r", dir: sit });
    expect(moveArgs(undefined, { dir: sit }, home, personShell)).toEqual({ error: expect.stringContaining("name the session") });
  });

  test("--to always names its session; --take goes with --to only", () => {
    expect(moveArgs("jx70y7r", { to: "mac", take: true }, home, inSession)).toEqual({ session: "jx70y7r", to: "mac" });
    expect(moveArgs(undefined, { to: "mac" }, home, inSession)).toEqual({ error: expect.stringContaining("name the session") });
    expect(moveArgs("jx70y7r", { dir: sit, take: true }, home, inSession)).toEqual({ error: expect.stringContaining("--take") });
  });

  test("--dir resolves against the shell's folder and must be a folder that exists", () => {
    expect(moveArgs("jx70y7r", { dir: "sit" }, path.join(home, "code"), personShell)).toEqual({ session: "jx70y7r", dir: sit });
    // A symlinked spelling resolves to the real folder, so the server refuses the session's own folder however it is written.
    expect(moveArgs("jx70y7r", { dir: "~/sit-link" }, home, personShell)).toEqual({ session: "jx70y7r", dir: sit });
    expect(moveArgs("jx70y7r", { dir: "~/code/nope" }, home, personShell)).toEqual({ error: `${path.join(home, "code", "nope")}: no folder there` });
    expect(moveArgs("jx70y7r", { dir: path.join(sit, "README.md") }, home, personShell)).toEqual({ error: expect.stringContaining("no folder there") });
  });
});
