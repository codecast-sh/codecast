import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import * as fs from "fs";
import * as os from "os";
import * as path from "path";
import { Command } from "commander";
import { pointCodecastDir } from "./test-helpers/codecastDir";
import { mountUsageSubcommands } from "./usageCommand";
import type { KeyCliDeps } from "./usageKeyCli";
import type { SourceCliDeps } from "./usageSourceCli";
import { setUsageKey } from "./usageKeys";
import { setUsageSource } from "./usageSources";

const KEY = ["usage", "sub", "key", "0123456789"].join("-");

describe("cast usage subcommands, mounted the way index.ts mounts them", () => {
  let dir: string;
  let saved: string | undefined;
  let out: string[];
  beforeEach(() => {
    saved = process.env.CODECAST_DIR;
    dir = fs.mkdtempSync(path.join(os.tmpdir(), "usage-sub-"));
    pointCodecastDir(dir);
    out = [];
  });
  afterEach(() => {
    if (saved === undefined) delete process.env.CODECAST_DIR;
    else process.env.CODECAST_DIR = saved;
    fs.rmSync(dir, { recursive: true, force: true });
  });

  const keyDeps: KeyCliDeps = { profiles: async () => [{ id: "go", dir: path.join(os.tmpdir(), "none") }], readKey: async () => KEY, log: (l) => out.push(l) };
  const sourceDeps: SourceCliDeps = { profiles: async () => [{ id: "go" }], readKey: async () => KEY, readKeyFile: () => KEY, log: (l) => out.push(l) };

  /** The program's shape: positional options turned on at the root once the commands exist, and `usage` with its own --all and --json and an action. */
  const build = () => {
    const ran: object[] = [];
    const program = new Command("cast").exitOverride();
    const usage = program.command("usage").option("--all", "every account").option("--json", "machine-readable report").action((o: object) => { ran.push(o); });
    mountUsageSubcommands(usage, { key: keyDeps, source: sourceDeps });
    // index.ts turns this on after every command is defined, so `usage` does not inherit it
    program.enablePositionalOptions();
    const strict = (c: Command) => { c.exitOverride(); c.commands.forEach(strict); };
    strict(program);
    return { program, ran };
  };
  const run = async (...args: string[]) => {
    const b = build();
    await b.program.parseAsync(["node", "cast", "usage", ...args]);
    return b.ran;
  };

  test("--json after `source ls` and `key ls` reaches the subcommand, and the usage report is not run", async () => {
    setUsageSource("team", { url: "https://usage.example.com/v1", maps_to: { kind: "agent", id: "codex" } });
    setUsageKey("go", "kimi", KEY);
    expect(await run("source", "ls", "--json")).toEqual([]);
    expect(JSON.parse(out.join("\n"))).toMatchObject({ sources: [{ name: "team" }] });
    out.length = 0;
    expect(await run("key", "ls", "--json")).toEqual([]);
    expect(JSON.parse(out.join("\n"))).toEqual([{ profile: "go", provider: "kimi", key_set: true, profile_found: true }]);
    expect(out.join("\n")).not.toContain(KEY);
  });

  test("`usage --json` and `usage --all --json` still run the report with their flags", async () => {
    expect(await run("--json")).toEqual([{ json: true }]);
    expect(await run("--all", "--json")).toEqual([{ all: true, json: true }]);
    expect(await run()).toEqual([{}]);
  });

  describe("a key typed as --key=<value> is not echoed by the parser's error", () => {
    let errors: string;
    let realWrite: typeof process.stderr.write;
    beforeEach(() => {
      errors = "";
      realWrite = process.stderr.write.bind(process.stderr);
      process.stderr.write = ((s: string | Uint8Array) => { errors += String(s); return true; }) as typeof process.stderr.write;
    });
    afterEach(() => { process.stderr.write = realWrite; });

    test("on source add, key set, and the usage command itself", async () => {
      for (const args of [
        ["source", "add", "t", "https://usage.example.com/v1", "--agent", "codex", `--key=${KEY}`],
        ["key", "set", "go", `--key=${KEY}`],
        [`--key=${KEY}`],
        ["source", `--key=${KEY}`],
      ]) {
        errors = "";
        await expect(run(...args)).rejects.toThrow();
        expect(errors).toContain("unknown option");
        expect(errors).toContain("--key=<hidden>");
        expect(errors).not.toContain(KEY);
      }
    });

    test("an unknown option without a value is reported as typed", async () => {
      await expect(run("source", "ls", "--nope")).rejects.toThrow();
      expect(errors).toContain("unknown option '--nope'");
    });
  });
});
