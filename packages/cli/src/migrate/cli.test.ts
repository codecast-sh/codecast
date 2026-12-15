import { afterAll, describe, expect, test } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { moveArgs, moveOutcomeLines, moveState } from "./cli";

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

describe("cast migrate move outcome", () => {
  const status = (s: Partial<{ executed_at: number; claimed_at: number; error: string }>) => ({ executed_at: null, claimed_at: null, error: null, ...s });

  test("a resume nobody has run is queued or starting, never failed", () => {
    expect(moveState(status({}))).toBe("queued");
    expect(moveState(null)).toBe("queued");
    expect(moveState(status({ claimed_at: 1 }))).toBe("starting");
    expect(moveState(status({ executed_at: 2 }))).toBe("resumed");
    expect(moveState(status({ executed_at: 2, error: "no checkout" }))).toBe("failed");
  });

  test("a queued move says it is queued, when it starts, and how to check it (jx78vnc read 'has not answered' as a failure)", () => {
    const online = moveOutcomeLines("jx7ft821", "jb-m2-pro", "queued", { online: true });
    expect(online[0]).toContain("queued on jb-m2-pro");
    expect(online[0]).toContain("starts there once it does");
    expect(online[0]).toContain("with the next message sent to it");
    expect(online[0]).not.toMatch(/not answered|failed/);
    expect(online[1]).toBe("  check: cast sessions jx7ft821");
    const offline = moveOutcomeLines("jx7ft821", "jb-m2-pro", "queued", { online: false });
    expect(offline[0]).toContain("which is offline");
    expect(offline[0]).toContain("back within 5 min");
    expect(moveOutcomeLines("jx7ft821", "jb-m2-pro", "starting", { online: true })).toEqual([
      "jx7ft821 → moving: jb-m2-pro picked it up and is still starting it",
      "  check: cast sessions jx7ft821",
    ]);
    expect(moveOutcomeLines("jx7ft821", "jb-m2-pro", "failed", { online: true, error: "no checkout" })).toEqual(["jx7ft821 → moved, but jb-m2-pro could not resume it: no checkout"]);
  });
});
