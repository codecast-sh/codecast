// A pooled copy is shown by who shared it when the sharer hides their login, and as it always was when they hide nothing.
// The listing, its JSON and the removal run the real command against a sandboxed home, so each `poolShown` call in
// index.ts is held by what a person reads, not by the source.
import { describe, expect, setDefaultTimeout, test } from "bun:test";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { poolMask, poolPick, poolRealName, poolShown } from "./poolDisplay";

setDefaultTimeout(30_000);

const hidden = (name: string, email: string, label = "pool-mia-xyz123") => ({ name, email, pool_share_id: "abcdef123456", pool_contributor: "Mia", pool_hidden: true, pool_label: label });
const shown = { name: "pool-zed", email: "zed@example.dev", pool_share_id: "fedcba654321", pool_contributor: "Zed", pool_hidden: false };
const own = { name: "own", email: "max.viewer@example.dev" };
const LEAK = /mia\.cole|mia\.colework/i;

describe("poolShown", () => {
  test("a hidden copy goes by the server's label whatever its name and login look like", () => {
    for (const [name, email] of [["pool-mia.cole", "mia.cole@example.dev"], ["pool-mia.colework", "mia.cole+work@example.dev"], [`pool-${"mia.cole.".repeat(5)}`.slice(0, 41), `${"mia.cole.".repeat(6)}x@example.dev`]] as const) {
      const out = poolShown(hidden(name, email));
      expect(out).toEqual({ name: "pool-mia-xyz123", email: undefined });
    }
  });
  test("a copy the server did not label reads by who shared it, never by a name built from the address", () => {
    expect(poolShown({ ...hidden("pool-mia.cole", "mia.cole@example.dev"), pool_label: undefined }).name).toBe("shared by Mia (123456)");
    expect(poolShown({ ...hidden("pool-mia.cole", "mia.cole@example.dev"), pool_label: undefined, pool_contributor: "mia.cole@example.dev" }).name).toBe("shared by a teammate (123456)");
  });
  test("a copy installed before the server said is treated as hidden", () => {
    const { pool_hidden: _drop, ...legacy } = hidden("pool-mia.cole", "mia.cole@example.dev");
    expect(poolShown(legacy).email).toBeUndefined();
  });
  test("a copy whose sharer hides nothing, and a profile of one's own, read as they always did", () => {
    expect(poolShown(shown)).toEqual({ name: "pool-zed", email: "zed@example.dev" });
    expect(poolShown(own)).toEqual({ name: "own", email: "max.viewer@example.dev" });
  });
});

describe("poolRealName and poolPick", () => {
  const profiles = [own, hidden("pool-mia.cole", "mia.cole@example.dev"), shown];
  test("a label resolves to its profile, a real name wins, and a name that fits none is left as typed", () => {
    expect(poolRealName(profiles, "pool-mia-xyz123")).toBe("pool-mia.cole");
    expect(poolRealName(profiles, "pool-zed")).toBe("pool-zed");
    expect(poolRealName([...profiles, { name: "pool-mia-xyz123", email: "x@example.dev" }], "pool-mia-xyz123")).toBe("pool-mia-xyz123");
    expect(poolRealName(profiles, "nobody")).toBe("nobody");
  });
  test("two copies that carry one label resolve to neither", () => {
    expect(poolRealName([hidden("pool-a", "a@example.dev"), hidden("pool-b", "b@example.dev")], "pool-mia-xyz123")).toBe("pool-mia-xyz123");
  });
  test("a pick says how to show it and whether its login is hidden", () => {
    expect(poolPick(profiles, "pool-mia-xyz123")).toEqual({ name: "pool-mia.cole", shown: "pool-mia-xyz123", hidden: true });
    expect(poolPick(profiles, "pool-zed")).toEqual({ name: "pool-zed", shown: "pool-zed", hidden: false });
    expect(poolPick(profiles, "own").hidden).toBe(false);
  });
  test("a message that names a hidden copy by its profile name or login reads as its label", () => {
    expect(poolMask(profiles, "Profile \"pool-mia.cole\" is mia.cole@example.dev, not pool-zed")).toBe("Profile \"pool-mia-xyz123\" is pool-mia-xyz123, not pool-zed");
  });
});

// a setup-token for a profile, so that a switch has something to carry the sessions on
const TOKEN = `${["sk", "ant", "oat01"].join("-")}-${"A".repeat(95)}`;
function cast(profiles: Record<string, object>, ...argv: string[]) { return castWith({ profiles, tokens: [] }, ...argv); }
function castWith({ profiles, tokens }: { profiles: Record<string, object>; tokens: string[] }, ...argv: string[]) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "pool-display-"));
  fs.mkdirSync(path.join(home, ".codecast"));
  // a stand-in for `claude`, which a sign-in would run: it says what it was asked and stops
  fs.mkdirSync(path.join(home, "bin"));
  fs.writeFileSync(path.join(home, "bin", "claude"), '#!/bin/sh\necho "claude $@"\nexit 1\n', { mode: 0o755 });
  // and one for a Mac's `security`, whose real answer lands in the output: no item is there
  fs.writeFileSync(path.join(home, "bin", "security"), '#!/bin/sh\nexit 44\n', { mode: 0o755 });
  fs.writeFileSync(path.join(home, ".codecast", "cc-accounts.json"), JSON.stringify({ profiles: Object.fromEntries(Object.entries(profiles).map(([k, v]: any) => [k, (({ name: _n, ...rest }) => rest)(v)])) }));
  // CC_ACCOUNTS_FORCE_FILE: a switch on a Mac writes to the keychain by its full path, and this home has none to write to
  const env = { PATH: `${path.join(home, "bin")}:${process.env.PATH}`, CC_ACCOUNTS_FORCE_FILE: "1", HOME: home, CODECAST_DIR: path.join(home, ".codecast") };
  for (const name of tokens) {
    const w = spawnSync(process.execPath, ["-e", `import { writeAccountToken } from ${JSON.stringify(path.join(import.meta.dir, "ccAccounts.ts"))}; writeAccountToken(${JSON.stringify(name)}, ${JSON.stringify(TOKEN)});`], { env, encoding: "utf8", timeout: 25_000 });
    expect(w.status).toBe(0);
  }
  const r = spawnSync(process.execPath, [path.join(import.meta.dir, "index.ts"), "accounts", ...argv], { env, encoding: "utf8", timeout: 25_000 });
  const index = JSON.parse(fs.readFileSync(path.join(home, ".codecast", "cc-accounts.json"), "utf8"));
  fs.rmSync(home, { recursive: true, force: true });
  return { out: `${r.stdout}${r.stderr}`, profiles: Object.keys(index.profiles) };
}
const store = { own, "pool-mia.cole": hidden("pool-mia.cole", "mia.cole@example.dev"), "pool-zed": shown };

describe("cast accounts", () => {
  test("ls lists a hidden copy by its label and a shown one as it was", () => {
    const { out } = cast(store, "ls");
    expect(out).not.toMatch(LEAK);
    expect(out).toContain("pool-mia-xyz123");
    expect(out).toContain("pool-zed zed@example.dev");
    expect(out).toContain("own max.viewer@example.dev");
  });
  test("ls --json carries the label and no address for a hidden copy", () => {
    const rows = JSON.parse(cast(store, "ls", "--json").out.split("\nNot authenticated")[0]);
    expect(JSON.stringify(rows)).not.toMatch(LEAK);
    expect(rows.find((r: any) => r.name === "pool-mia-xyz123")).toMatchObject({ pool_hidden: true });
    expect(rows.find((r: any) => r.name === "pool-zed").email).toBe("zed@example.dev");
  });
  test("rm takes the label it printed, names it by the label and removes the right profile", () => {
    const r = cast(store, "rm", "pool-mia-xyz123");
    expect(r.out).not.toMatch(LEAK);
    expect(r.out).toContain("removed pool-mia-xyz123");
    expect(r.profiles).toEqual(["own", "pool-zed"]);
    const shownOne = cast(store, "rm", "pool-zed");
    expect(shownOne.out).toContain("removed pool-zed (zed@example.dev)");
  });
  test("use and signin take the label too, and print and send no address for a hidden copy", () => {
    for (const verb of ["use", "signin"]) {
      const r = cast(store, verb, "pool-mia-xyz123");
      expect(r.out).not.toMatch(LEAK);
      expect(r.out).not.toMatch(/No saved profile/);
    }
    expect(cast(store, "signin", "pool-zed").out).toContain("--email zed@example.dev");
  });
  test("a switch onto a copy prints the label, and the address only of a copy whose sharer shows it", () => {
    const withTokens = (...names: string[]) => ({ profiles: store, tokens: names });
    const hiddenOne = castWith(withTokens("pool-mia.cole"), "use", "pool-mia-xyz123").out;
    expect(hiddenOne).toContain("switched to pool-mia-xyz123");
    expect(hiddenOne).not.toMatch(LEAK);
    expect(castWith(withTokens("pool-zed"), "use", "pool-zed").out).toContain("switched to pool-zed (zed@example.dev)");
  });
  test("use --continue prints the server's refusal with the copy's name and login as its label", async () => {
    const server = Bun.serve({ port: 0, fetch: () => Response.json({ error: "Not switched: pool-mia.cole (mia.cole@example.dev) is spent" }, { status: 400 }) });
    const home = fs.mkdtempSync(path.join(os.tmpdir(), "pool-display-"));
    try {
      fs.mkdirSync(path.join(home, ".codecast"));
      fs.writeFileSync(path.join(home, ".codecast", "cc-accounts.json"), JSON.stringify({ profiles: Object.fromEntries(Object.entries(store).map(([k, v]: any) => [k, (({ name: _n, ...rest }) => rest)(v)])) }));
      fs.writeFileSync(path.join(home, ".codecast", "config.json"), JSON.stringify({ auth_token: "t", convex_url: `http://127.0.0.1:${server.port}` }));
      const run = Bun.spawn([process.execPath, path.join(import.meta.dir, "index.ts"), "accounts", "use", "pool-mia-xyz123", "--continue"], { env: { PATH: process.env.PATH ?? "", HOME: home, CODECAST_DIR: path.join(home, ".codecast") }, stdout: "pipe", stderr: "pipe" });
      const out = `${await new Response(run.stdout).text()}${await new Response(run.stderr).text()}`;
      await run.exited;
      expect(out).toContain("Not switched: pool-mia-xyz123 (pool-mia-xyz123) is spent");
      expect(out).not.toMatch(LEAK);
    } finally {
      server.stop(true);
      fs.rmSync(home, { recursive: true, force: true });
    }
  });
});
