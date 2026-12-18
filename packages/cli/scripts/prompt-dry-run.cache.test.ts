import { afterAll, describe, expect, test } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { fiveMinuteCache } from "./prompt-dry-run-model.ts";
import { claudeExecutable } from "./prompt-dry-run-sandbox.ts";

describe("fiveMinuteCache", () => {
  test("every breakpoint drops the hour TTL and nothing else moves; a tool call's own input is left as the agent wrote it", () => {
    const req = {
      system: [{ type: "text", text: "s", cache_control: { type: "ephemeral", ttl: "1h" } }],
      tools: [{ name: "Bash", cache_control: { type: "ephemeral", ttl: "1h" } }],
      messages: [
        { role: "user", content: [{ type: "text", text: "hi", cache_control: { type: "ephemeral", ttl: "1h" } }] },
        { role: "assistant", content: [{ type: "tool_use", id: "t", name: "Write", input: { cache_control: { ttl: "1h" } } }] },
      ],
    };
    fiveMinuteCache(req);
    expect(req.system[0]!.cache_control).toEqual({ type: "ephemeral" });
    expect(req.tools[0]!.cache_control).toEqual({ type: "ephemeral" });
    expect((req.messages[0]!.content[0] as any).cache_control).toEqual({ type: "ephemeral" });
    expect((req.messages[1]!.content[0] as any).input).toEqual({ cache_control: { ttl: "1h" } });
  });
});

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
