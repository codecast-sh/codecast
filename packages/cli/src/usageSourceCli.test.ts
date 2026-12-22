import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import * as fs from "fs";
import * as os from "os";
import * as path from "path";
import { Command } from "commander";
import { pointCodecastDir } from "./test-helpers/codecastDir";
import { usageSourceCommand } from "./usageCommand";
import { UsageSourceError, runSourceAdd, runSourceLs, runSourceRm, type SourceCliDeps } from "./usageSourceCli";
import { setUsageKey } from "./usageKeys";
import { listUsageSources, readUsageSources, usageSourcesPath } from "./usageSources";

const KEY = ["usage", "source", "key", "0123456789"].join("-");
const URL1 = "https://usage.example.com/v1";

describe("cast usage source", () => {
  let dir: string;
  let saved: string | undefined;
  let out: string[];
  beforeEach(() => {
    saved = process.env.CODECAST_DIR;
    dir = fs.mkdtempSync(path.join(os.tmpdir(), "usage-source-cli-"));
    pointCodecastDir(dir);
    out = [];
  });
  afterEach(() => {
    if (saved === undefined) delete process.env.CODECAST_DIR;
    else process.env.CODECAST_DIR = saved;
    fs.rmSync(dir, { recursive: true, force: true });
  });

  const deps = (over: Partial<SourceCliDeps> = {}, asked: string[] = []): SourceCliDeps => ({
    profiles: async () => [{ id: "go" }, { id: "custom" }],
    readKey: async (prompt) => { asked.push(prompt); return KEY; },
    readKeyFile: () => KEY,
    log: (line) => out.push(line),
    ...over,
  });
  const refused = async (p: Promise<unknown>, re: RegExp) => {
    const err = await p.then(() => null, (e) => e);
    expect(err).toBeInstanceOf(UsageSourceError);
    expect((err as Error).message).toMatch(re);
    expect((err as Error).message).not.toContain(KEY);
    return (err as Error).message;
  };

  test("add stores a source for an agent with no key, and for a profile with a key from the prompt, 0600", async () => {
    await runSourceAdd("team", URL1, { agent: "codex" }, deps());
    const asked: string[] = [];
    await runSourceAdd("gw", "http://localhost:8787/usage", { profile: "go", key: true }, deps({}, asked));
    expect(readUsageSources().sources.map((s) => [s.name, s.maps_to, s.key])).toEqual([
      ["gw", { kind: "profile", id: "go" }, KEY],
      ["team", { kind: "agent", id: "codex" }, undefined],
    ]);
    expect(asked).toEqual(["usage key for gw: "]);
    expect(fs.statSync(usageSourcesPath()).mode & 0o777).toBe(0o600);
    expect(out.join("\n")).not.toContain(KEY);
    expect(out.join("\n")).toContain("with its key");
  });

  test("the key can come from a file, and a bad one is refused without its content or the key", async () => {
    await runSourceAdd("team", URL1, { agent: "codex", keyFile: "/some/key" }, deps());
    expect(readUsageSources().sources[0]!.key).toBe(KEY);
    await refused(runSourceAdd("t2", URL1, { agent: "codex", keyFile: "/some/key" }, deps({ readKeyFile: () => "has a space" })), /does not look like a key/);
    await refused(runSourceAdd("t3", URL1, { agent: "codex", key: true }, deps({ readKey: async () => "short" })), /does not look like a key/);
    await refused(runSourceAdd("t4", URL1, { agent: "codex", key: true, keyFile: "/x" }, deps()), /not both/);
    expect(listUsageSources().sources.map((s) => s.name)).toEqual(["team"]);
  });

  test("the default key file reader refuses a missing, oversized or unreadable file with a fixed message", async () => {
    const { defaultSourceCliDeps } = await import("./usageSourceCli");
    const big = path.join(dir, "big");
    fs.writeFileSync(big, "x".repeat(10_000));
    const ok = path.join(dir, "ok");
    fs.writeFileSync(ok, `${KEY}\nsecond line\n`);
    expect(defaultSourceCliDeps.readKeyFile(ok)).toBe(KEY);
    for (const f of [big, path.join(dir, "missing"), dir]) expect(() => defaultSourceCliDeps.readKeyFile(f)).toThrow("cannot read the key file");
  });

  test("a URL the policy refuses is refused before anything is read or stored", async () => {
    const asked: string[] = [];
    const pw = ["zq", "xv", "7731"].join("");
    for (const u of ["http://example.com/u", "http://localtest.me/u", `https://me:${pw}@usage.example.com/u`, "https://usage.example.com/u?token=1", "ftp://x.example.com/u"]) {
      const msg = await refused(runSourceAdd("s", u, { agent: "codex", key: true }, deps({}, asked)), /.+/);
      expect(msg).not.toContain(pw);
      expect(msg).not.toContain("example.com");
    }
    expect(asked).toEqual([]);
    expect(fs.existsSync(usageSourcesPath())).toBe(false);
  });

  test("it needs exactly one of --agent and --profile, a known agent, and a profile on this machine", async () => {
    await refused(runSourceAdd("s", URL1, {}, deps()), /exactly one of/);
    await refused(runSourceAdd("s", URL1, { agent: "codex", profile: "go" }, deps()), /exactly one of/);
    await refused(runSourceAdd("s", URL1, { agent: "gpt-nine" }, deps()), /unknown agent client "gpt-nine": use .*codex/);
    await refused(runSourceAdd("s", URL1, { agent: "codecast" }, deps()), /unknown agent client/);
    await refused(runSourceAdd("s", URL1, { profile: "gone" }, deps()), /no provider profile named "gone" on this machine/);
    await refused(runSourceAdd("Bad Name", URL1, { agent: "codex" }, deps()), /valid source name/);
    expect(fs.existsSync(usageSourcesPath())).toBe(false);
  });

  test("one profile has one source, and replacing a source by its own name is fine", async () => {
    await runSourceAdd("a", URL1, { profile: "go" }, deps());
    await refused(runSourceAdd("b", URL1, { profile: "go" }, deps()), /already read by the source "a"/);
    await runSourceAdd("a", "https://other.example.com/u", { profile: "go" }, deps());
    expect(listUsageSources().sources.map((s) => s.url)).toEqual(["https://other.example.com/u"]);
  });

  test("add says a source is saved but not read when its profile has a usage key of its own, and ls shows it", async () => {
    setUsageKey("go", "kimi", KEY);
    await runSourceAdd("gw", URL1, { profile: "go", key: true }, deps());
    expect(out.at(-1)).toContain("Saved the usage source gw with its key, but it is not read: profile \"go\" is read through its own usage key, which wins");
    expect(out.join("\n")).not.toContain(KEY);
    out.length = 0;
    await runSourceLs(deps(), false);
    expect(out[0]).toMatch(/^gw\s+https:\/\/usage\.example\.com\/v1\s+profile go\s+key set\s+\(profile "go" is read through its own usage key/);
    out.length = 0;
    await runSourceLs(deps(), true);
    expect(JSON.parse(out.join("\n")).sources[0]).toMatchObject({ name: "gw", status: expect.stringContaining("own usage key") });
    // and a source that is read says so as before
    out.length = 0;
    await runSourceAdd("team", URL1, { agent: "codex" }, deps());
    expect(out[0]).toContain("The daemon reads it on its next poll");
  });

  test("an unreadable sources file is not overwritten by add or rm", async () => {
    fs.writeFileSync(usageSourcesPath(), "{ nope");
    await refused(runSourceAdd("s", URL1, { agent: "codex" }, deps()), /not readable/);
    await refused(runSourceRm("s", deps()), /not readable/);
    expect(fs.readFileSync(usageSourcesPath(), "utf8")).toBe("{ nope");
  });

  test("rm removes a source and says when there was none", async () => {
    await runSourceAdd("a", URL1, { agent: "codex" }, deps());
    await runSourceRm("a", deps());
    await runSourceRm("a", deps());
    expect(out.slice(-2)).toEqual(["Removed the usage source a.", "No usage source named a."]);
  });

  test("ls lists each source with its mapping and whether a key is set, never the key, and flags a mapping that points at nothing", async () => {
    await runSourceAdd("team", URL1, { agent: "codex", key: true }, deps());
    await runSourceAdd("gw", "http://127.0.0.1:9000/usage", { profile: "go" }, deps());
    // a profile removed later, and an agent this build does not know, both stay listed
    const raw = JSON.parse(fs.readFileSync(usageSourcesPath(), "utf8"));
    raw.sources.gw.maps_to.id = "removed";
    raw.sources.old = { url: URL1, maps_to: { kind: "agent", id: "gpt-nine" } };
    fs.writeFileSync(usageSourcesPath(), JSON.stringify(raw));
    out.length = 0;
    await runSourceLs(deps(), false);
    expect(out).toHaveLength(3);
    expect(out[0]).toMatch(/^gw\s+http:\/\/127\.0\.0\.1:9000\/usage\s+profile removed\s+no key\s+\(provider profile "removed" is not on this machine\)$/);
    expect(out[1]).toMatch(/^old\s+.*agent gpt-nine\s+no key\s+\(unknown agent client "gpt-nine"/);
    expect(out[2]).toMatch(/^team\s+https:\/\/usage\.example\.com\/v1\s+agent codex\s+key set$/);
    expect(out.join("\n")).not.toContain(KEY);
    out.length = 0;
    await runSourceLs(deps(), true);
    const json = JSON.parse(out.join("\n"));
    expect(json.sources.map((r: { name: string; key_set: boolean; status: string }) => [r.name, r.key_set, r.status === "ok"])).toEqual([["gw", false, false], ["old", false, false], ["team", true, true]]);
    expect(out.join("\n")).not.toContain(KEY);
  });

  test("ls with none says how to add one, and an unreadable file is named", async () => {
    await runSourceLs(deps(), false);
    expect(out[0]).toContain("cast usage source add");
    fs.writeFileSync(usageSourcesPath(), "{ nope");
    out.length = 0;
    await runSourceLs(deps(), false);
    expect(out).toEqual([expect.stringContaining("not a usable usage sources file")]);
    out.length = 0;
    await runSourceLs(deps(), true);
    expect(JSON.parse(out.join("\n"))).toMatchObject({ sources: [], problem: expect.stringContaining("not a usable") });
  });

  test("the command wires add, rm and ls, takes the key from no argument, and turns a refusal into an exit code", async () => {
    const cmd = new Command("usage").addCommand(usageSourceCommand(deps()));
    const errors: string[] = [];
    const origErr = console.error;
    console.error = (m: string) => errors.push(m);
    try {
      await cmd.parseAsync(["node", "cast", "source", "add", "team", URL1, "--agent", "codex", "--key"]);
      expect(readUsageSources().sources[0]).toMatchObject({ name: "team", key: KEY });
      await cmd.parseAsync(["node", "cast", "source", "add", "bad", "http://example.com/u", "--agent", "codex"]);
      expect(process.exitCode).toBe(1);
      expect(errors[0]).toContain("http is only allowed");
      process.exitCode = 0;
      // `--key` is a flag that takes no value: a key cannot be handed over on the command line
      const add = cmd.commands[0]!.commands.find((c) => c.name() === "add")!;
      expect(add.options.find((o) => o.long === "--key")).toMatchObject({ required: false, optional: false });
      expect(add.registeredArguments.map((a) => a.name())).toEqual(["name", "url"]);
      await cmd.parseAsync(["node", "cast", "source", "ls", "--json"]);
      await cmd.parseAsync(["node", "cast", "source", "rm", "team"]);
    } finally {
      console.error = origErr;
      process.exitCode = 0;
    }
    expect(listUsageSources().sources).toEqual([]);
    expect(out.join("\n")).not.toContain(KEY);
  });
});
