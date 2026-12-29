// A codecast section on disk whose on/off key is missing from config.json
// (ct-119249). The key has three states: true keeps the section current, false
// means removed, and missing used to leave the section at its old text for good
// while `cast doctor` said nothing. Driven through the real CLI in a scratch
// HOME, because index.ts parses argv at module scope and cannot be imported.

import { afterEach, describe, expect, test } from "bun:test";
import { spawn } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { SNIPPET_CATALOG, stripSnippetStamp } from "@codecast/shared/contracts";
import { personEnv } from "./sessionIdentity";
import { cutOwnedSections, findOwnedSections, REFERENCES_SECTION } from "./snippets.js";

const SECTIONS = SNIPPET_CATALOG.flatMap((d) =>
  d.section ? [{ slug: d.slug, key: d.enabledKey, spec: d.section.spec, body: d.section.body.trim() }] : []);
const section = (slug: string) => SECTIONS.find((s) => s.slug === slug)!;
/** The section as an older cast wrote it: one more line under the heading. */
const old = (s: (typeof SECTIONS)[number]) => s.body.replace("\n", `\nAn older cast wrote this about ${s.slug}.\n`);

const homes: string[] = [];
afterEach(() => {
  for (const home of homes.splice(0)) fs.rmSync(home, { recursive: true, force: true });
});

function machine(config: Record<string, unknown>, claudeMd = "") {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "cast-missing-key-"));
  homes.push(home);
  const configDir = path.join(home, ".codecast");
  const claudePath = path.join(home, ".claude", "CLAUDE.md");
  fs.mkdirSync(configDir);
  fs.mkdirSync(path.dirname(claudePath));
  fs.writeFileSync(path.join(configDir, "update-state.json"), JSON.stringify({ lastCheck: new Date().toISOString() }));
  fs.writeFileSync(path.join(configDir, "config.json"), JSON.stringify(config));
  fs.writeFileSync(claudePath, claudeMd);
  return {
    cast: (args: string[], extraEnv: Record<string, string> = {}) => new Promise<string>((resolve, reject) => {
      const child = spawn(process.execPath, [path.join(import.meta.dir, "index.ts"), ...args], {
        env: { ...personEnv(process.env), HOME: home, CODECAST_DIR: configDir, CODECAST_NO_AUTO_UPDATE: "1", CODECAST_NO_AUTOSTART: "1", NO_COLOR: "1", ...extraEnv },
        stdio: ["ignore", "pipe", "inherit"],
        timeout: 60_000,
      });
      let stdout = "";
      child.stdout.setEncoding("utf8").on("data", (chunk) => { stdout += chunk; });
      child.on("error", reject);
      child.on("close", () => resolve(stdout));
    }),
    claudeMd: () => fs.readFileSync(claudePath, "utf8"),
    config: () => JSON.parse(fs.readFileSync(path.join(configDir, "config.json"), "utf8")) as Record<string, unknown>,
  };
}

/** Reads one section's state on the machine: its copies and text in CLAUDE.md, and its key. */
function stateOf(m: ReturnType<typeof machine>) {
  const text = m.claudeMd();
  const config = m.config();
  return (s: (typeof SECTIONS)[number]) => {
    const blocks = findOwnedSections(text, s.spec).map((b) => stripSnippetStamp(text.slice(b.start, b.end)).trim());
    const found = blocks.length !== 1 ? `${blocks.length} copies` : blocks[0] === s.body ? "today's text" : "old text";
    return `${s.slug}: ${found}, ${s.key} ${config[s.key]}`;
  };
}

describe("a codecast section whose key is missing from config.json", () => {
  test("a refresh brings every section in the catalog to today's text and restores its key", async () => {
    const m = machine({}, SECTIONS.map(old).join("\n\n") + "\n");
    expect(SECTIONS.map(stateOf(m))).toEqual(SECTIONS.map((s) => `${s.slug}: old text, ${s.key} undefined`));

    await m.cast(["snippets-refresh"]);
    expect(SECTIONS.map(stateOf(m))).toEqual(SECTIONS.map((s) => `${s.slug}: today's text, ${s.key} true`));

    const after = m.claudeMd();
    await m.cast(["snippets-refresh"]);
    expect(m.claudeMd()).toBe(after);
  }, 120_000);

  test("a refresh leaves alone an explicit off, a section not on disk and the person's own text", async () => {
    const off = section("decide"); // turned off by the person: key is false
    const absent = section("sim"); // not on disk, no key
    const theirs = section("browser"); // the person's own section under our heading
    const frozen = SECTIONS.filter((s) => ![off, absent, theirs].includes(s));
    const triggersEnd = section("triggers").spec.endMarker;
    const before = [
      "# My notes\n\nkeep me",
      `## Git\n\nmy git rules\n${triggersEnd}\n#\n## Mine\n\nmy other rules`, // an end marker with no section above it
      `${theirs.spec.headings[0]}\n\nI like Firefox.`,
      ...[...frozen, off].map(old),
      "## Last\n\nkeep me too",
    ].join("\n\n") + "\n";
    const m = machine({ chat_enabled: true, [off.key]: false }, before);

    expect(await m.cast(["snippets-refresh"])).toContain("snippets refreshed");

    const after = m.claudeMd();
    const state = stateOf(m);
    expect(frozen.map(state)).toEqual(frozen.map((s) => `${s.slug}: today's text, ${s.key} true`));
    expect([off, absent, theirs].map(state)).toEqual([
      `decide: old text, ${off.key} false`,
      `sim: 0 copies, ${absent.key} undefined`,
      `browser: 0 copies, ${theirs.key} undefined`,
    ]);

    const ownLines = (text: string) => [REFERENCES_SECTION, ...SECTIONS.map((s) => s.spec)]
      .reduce((t, spec) => cutOwnedSections(t, spec), text)
      .split("\n").filter((line) => line.trim() && line !== triggersEnd);
    expect(ownLines(after)).toEqual(ownLines(before));

    await m.cast(["snippets-refresh"]);
    expect(m.claudeMd()).toBe(after);
  }, 120_000);

  test("a Triggers end marker with no Triggers block above it adds no section and no key", async () => {
    const triggers = section("triggers");
    const before = `## Git\n\nmy git rules\n${triggers.spec.endMarker}\n#\n## Mine\n\nmy other rules\n`;
    const m = machine({ memory_enabled: false }, before);
    await m.cast(["snippets-refresh"]);
    expect(m.claudeMd()).toBe(before);
    expect(m.config()[triggers.key]).toBeUndefined();
  }, 120_000);

  test("a refresh with an unreadable sign-in token still knows an explicit off", async () => {
    const memory = section("memory");
    const off = section("decide");
    const saved = { auth_token: "enc:v1:AAAA:BBBB:CCCC", team_id: "team1", [off.key]: false };
    const m = machine(saved, [old(memory), old(off)].join("\n\n") + "\n");
    await m.cast(["snippets-refresh"]);
    expect(m.config()).toMatchObject({ ...saved, [memory.key]: true });
    expect(stripSnippetStamp(m.claudeMd())).toContain(memory.body);
    expect(m.claudeMd()).toContain(old(off));
  }, 120_000);

  test.each(["old", "today's"])("cast doctor warns about it and names it (%s text)", async (age) => {
    const memory = section("memory");
    const chat = section("chat");
    const off = section("decide");
    // Nothing listens on port 1, so doctor's server checks fail without leaving the machine.
    const m = machine(
      { auth_token: "test-token", convex_url: "http://127.0.0.1:1", chat_enabled: true, [off.key]: false },
      [chat.body, age === "old" ? old(memory) : memory.body, off.body].join("\n\n") + "\n",
    );
    const stdout = await m.cast(["doctor", "--no-e2e", "--json"]);
    const report = JSON.parse(stdout.slice(stdout.indexOf("{"))) as { checks: Array<{ name: string; status: string; detail: string }> };
    const guidance = report.checks.find((c) => c.name === "guidance")!;
    expect(guidance).toMatchObject({ status: "warn" });
    expect(guidance.detail).toMatch(/\bmemory\b.*\bkey\b|\bkey\b.*\bmemory\b/i);
    expect(guidance.detail).not.toContain("decide");
  }, 120_000);
});

// The two ways found to lose the keys while the sections stay on disk.
describe("the on/off keys survive", () => {
  const unreadable = { auth_token: "enc:v1:AAAA:BBBB:CCCC", team_id: "team1", memory_enabled: true, task_enabled: false };

  test("saving a setting when the sign-in token cannot be read", async () => {
    const m = machine(unreadable);
    await m.cast(["config", "excluded_paths", "/x"]);
    expect(m.config()).toMatchObject({ ...unreadable, excluded_paths: "/x" });
  }, 120_000);

  const allOff = { memory_enabled: false, work_enabled: false, skills_enabled: false };
  const viaToken = ["login", "setup-token"];
  const viaBrowser = ["auth"];
  test.each([
    ["cast login on a new machine", viaToken, {}, { memory_enabled: true, work_enabled: true }],
    ["cast login when the token cannot be read", viaToken, unreadable, { memory_enabled: true, task_enabled: false }],
    ["cast auth when the token cannot be read", viaBrowser, unreadable, { memory_enabled: true, task_enabled: false }],
    ["cast login with the defaults turned off", viaToken, { ...unreadable, ...allOff }, allOff],
  ])("signing in with no terminal: %s", async (_name, args, before, keys) => {
    const server = Bun.serve({
      port: 0,
      hostname: "127.0.0.1",
      // claim-auth is what `cast auth` polls while the person signs in elsewhere.
      fetch: (req): Response => ["/cli/exchange-token", "/cli/claim-auth"].includes(new URL(req.url).pathname)
        ? Response.json({ user_id: "user1", team_id: "team1", auth_token: "new-token", convex_url: server.url.origin })
        : Response.json({}, { status: 404 }),
    });
    try {
      const m = machine(before);
      // SSH_CONNECTION: `cast auth` prints its link instead of opening a browser.
      const stdout = await m.cast(args, { CONVEX_URL: server.url.origin, SSH_CONNECTION: "test" });
      expect(stdout).toMatch(/Linked successfully!|Authenticated successfully!/);
      const config = m.config();
      expect(Object.fromEntries(Object.keys(keys).map((key) => [key, config[key]]))).toEqual(keys);
      // Every section sign-in left on disk has its key on, or it freezes there.
      const onDisk = SECTIONS.filter((s) => findOwnedSections(m.claudeMd(), s.spec).length > 0);
      expect(onDisk.map((s) => s.slug).includes("memory")).toBe(keys.memory_enabled);
      expect(onDisk.filter((s) => config[s.key] !== true).map((s) => s.slug)).toEqual([]);
    } finally {
      server.stop(true);
    }
  }, 120_000);
});
