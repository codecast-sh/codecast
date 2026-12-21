import { afterAll, describe, expect, test } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { claudeExecutable } from "./prompt-dry-run-sandbox.ts";

describe("claudeExecutable", () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "dry-run-claude-"));
  const env = { HOME: process.env.HOME, PATH: process.env.PATH };
  afterAll(() => {
    Object.assign(process.env, env);
    fs.rmSync(root, { recursive: true, force: true });
  });
  const bin = path.join(root, "bin");
  const versions = path.join(root, ".local", "share", "claude", "versions");
  fs.mkdirSync(bin, { recursive: true });
  fs.mkdirSync(versions, { recursive: true });
  for (const v of ["2.1.9", "2.1.10", "2.1.11.tmp.1"]) fs.writeFileSync(path.join(versions, v), "\xcf\xfa\xed\xfe");

  test("a launcher script on PATH is looked past to the newest native version, which needs no $HOME to start", () => {
    fs.writeFileSync(path.join(bin, "claude"), '#!/bin/bash\nexec "$HOME/.local/share/claude/versions/x" "$@"\n', { mode: 0o755 });
    Object.assign(process.env, { HOME: root, PATH: bin });
    expect(claudeExecutable()).toBe(fs.realpathSync(path.join(versions, "2.1.10")));
  });

  test("a native binary on PATH is used as it is, through its links", () => {
    fs.rmSync(path.join(bin, "claude"));
    fs.symlinkSync(path.join(versions, "2.1.9"), path.join(bin, "claude"));
    Object.assign(process.env, { HOME: root, PATH: bin });
    expect(claudeExecutable()).toBe(fs.realpathSync(path.join(versions, "2.1.9")));
  });
});
