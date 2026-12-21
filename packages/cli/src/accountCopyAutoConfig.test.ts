import { describe, expect, test } from "bun:test";
import * as fs from "node:fs";
import * as path from "node:path";
import { fileURLToPath } from "node:url";
import { ACCOUNT_COPY_AUTO_WARNING } from "./accountCopyAutoWarning.js";

const INDEX = fs.readFileSync(path.join(path.dirname(fileURLToPath(import.meta.url)), "index.ts"), "utf-8");

describe("claude_account_copy_auto in `cast config`", () => {
  test("is settable, so `cast config set` and `cast config get` accept it", () => {
    expect(INDEX).toMatch(/CONFIG_SETTABLE_KEYS = \[[^\]]*"claude_account_copy_auto"/);
  });

  test("is a boolean key, so the setter takes true/false and stores a boolean", () => {
    expect(INDEX).toMatch(/BOOLEAN_CONFIG_KEYS = new Set<string>\(\[[^\]]*"claude_account_copy_auto"/);
  });

  test("is off unless the config says exactly true", () => {
    expect(INDEX).not.toMatch(/claude_account_copy_auto\s*[:=]\s*true/);
  });

  test("turning it on prints the history-sharing warning, once and only for this key", () => {
    expect(ACCOUNT_COPY_AUTO_WARNING.includes("\n")).toBe(false);
    expect(ACCOUNT_COPY_AUTO_WARNING).toMatch(/shares its history with the account now signed in/);
    expect(ACCOUNT_COPY_AUTO_WARNING).toMatch(/across organizations/);
    expect(INDEX).toMatch(/if \(configKey === "claude_account_copy_auto" && stored === true\) console\.log\(ACCOUNT_COPY_AUTO_WARNING\);/);
    expect(INDEX.split("ACCOUNT_COPY_AUTO_WARNING").length - 1).toBe(2);
  });
});
