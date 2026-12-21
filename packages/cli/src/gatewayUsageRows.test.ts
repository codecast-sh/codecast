import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import * as fs from "fs";
import * as os from "os";
import * as path from "path";
import { GATEWAY_READING_STALE_MS, buildGatewayUsageRows, loadLocalGatewayUsageRows, type GatewayRowProfile } from "./gatewayUsageRows";
import { NO_USAGE_KEY_REASON } from "./gatewayUsage";
import { resetClaudeConfigDirsCache } from "./claudeConfigDirs";
import { setUsageKey } from "./usageKeys";
import { setRemoteMarkerForTests } from "./remote/device";
import { buildAllProviderUsage, renderAccountUsage } from "./usageCommand";

const now = Date.parse("2026-12-15T12:00:00Z");
const H = 60 * 60 * 1000;
const c = { dim: "", reset: "", cyan: "", red: "", yellow: "", green: "" };
const prof = (id: string, provider: GatewayRowProfile["provider"] = "opencode-go"): GatewayRowProfile => ({ id, provider });
const keyed = (...ids: string[]) => Object.fromEntries(ids.map((id) => [id, { provider: "opencode-go" as const }]));
const oc = { provider: "opencode-go" as const };
const km = { provider: "kimi" as const };
const ctx = { remote: false };

describe("buildGatewayUsageRows", () => {
  test("a profile with a key shows that subscription's windows in the shared row shape", () => {
    const rows = buildGatewayUsageRows([prof("go")], keyed("go"), {
      go: { provider: "opencode-go", fetched_at: now - 60_000, session: { percent: 30, resets_at: now + 2 * H }, weekly: { percent: 60, resets_at: now + 50 * H }, monthly: { percent: 10, resets_at: now + 400 * H } },
    }, now, ctx);
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({
      provider: "opencode-go",
      via: "claude-profile",
      name: "go",
      active: false,
      switch_target: false,
      has_room: true,
      reading: "known",
      status: "headroom",
      worst: 60,
      session: { percent: 30, resets_at: now + 2 * H },
      weekly: { percent: 60 },
      monthly: { percent: 10 },
      fetched_at: now - 60_000,
    });
    expect(rows[0]!.windows.map((w) => w.label)).toEqual(["Session (5h)", "Week (7d)", "Month"]);
    expect(rows[0]).not.toHaveProperty("reason");
    expect(rows[0]).not.toHaveProperty("hint");
  });

  test("a pegged window is exhausted, a rolled one reads 0", () => {
    const [spent, rolled] = buildGatewayUsageRows([prof("a"), prof("b", "kimi")], { a: oc, b: km }, {
      a: { provider: "opencode-go", fetched_at: now, weekly: { percent: 100, resets_at: now + H } },
      b: { provider: "kimi", fetched_at: now, session: { percent: 90, resets_at: now - H }, weekly: { percent: 20, resets_at: now + H } },
    }, now, ctx);
    expect(spent).toMatchObject({ status: "exhausted", has_room: false, worst: 100 });
    expect(rolled!.session).toEqual({ percent: 0, resets_at: now - H });
    expect(rolled).toMatchObject({ status: "headroom", worst: 20 });
  });

  test("a window that reset after the last reading is unmeasured, and the row unknown, not 0% with headroom", () => {
    const M = 60_000;
    // read 20 minutes ago (inside the staleness window), the 5h window reset 10 minutes ago
    const [row, quota] = buildGatewayUsageRows([prof("a"), prof("k", "kimi")], { a: oc, k: km }, {
      a: { provider: "opencode-go", fetched_at: now - 20 * M, session: { percent: 100, resets_at: now - 10 * M }, weekly: { percent: 40, resets_at: now + 50 * H } },
      k: { provider: "kimi", fetched_at: now - 20 * M, quota: [{ percent: 100, resets_at: now - 10 * M }] },
    }, now, ctx);
    for (const r of [row!, quota!]) {
      expect(r).toMatchObject({ reading: "unknown", status: "no data", has_room: null, worst: null });
      expect(r.reason).toContain("reset after the last reading");
      expect(r.windows.every((w) => w.percent === null)).toBe(true);
      expect(r).not.toHaveProperty("session");
      expect(r).not.toHaveProperty("weekly");
    }
    expect(row!.reason).toContain("Session (5h)");
    expect(row!.reason).toContain("its usage is not measured");
    // several windows: the reason does not say "its"
    const [two] = buildGatewayUsageRows([prof("a")], { a: oc }, {
      a: { provider: "opencode-go", fetched_at: now - 20 * M, session: { percent: 1, resets_at: now - 10 * M }, weekly: { percent: 2, resets_at: now - 5 * M } },
    }, now, ctx);
    expect(two!.reason).toContain("Session (5h), Week (7d) reset after the last reading");
    expect(two!.reason).toContain("their usage is not measured");
  });

  test("a live window at its limit keeps the row exhausted beside an unmeasured one", () => {
    const M = 60_000;
    const [row] = buildGatewayUsageRows([prof("a")], { a: oc }, {
      a: { provider: "opencode-go", fetched_at: now - 20 * M, session: { percent: 10, resets_at: now - 10 * M }, weekly: { percent: 100, resets_at: now + 50 * H } },
    }, now, ctx);
    expect(row).toMatchObject({ reading: "known", status: "exhausted", has_room: false, worst: 100 });
    expect(row).not.toHaveProperty("session");
    expect(row!.windows[0]).toMatchObject({ percent: null });
  });

  test("a Kimi quota of no stated span shows as a Quota and still counts toward room", () => {
    const [row] = buildGatewayUsageRows([prof("k", "kimi")], { k: km }, { k: { provider: "kimi", fetched_at: now, quota: [{ percent: 100, resets_at: now + H }] } }, now, ctx);
    expect(row!.windows.map((w) => w.label)).toEqual(["Quota"]);
    expect(row).toMatchObject({ has_room: false, status: "exhausted", reading: "known" });
    expect(row).not.toHaveProperty("session");
  });

  test("a gateway profile with no usage key says so and carries the command that fixes it, before any daemon reading", () => {
    const [row] = buildGatewayUsageRows([prof("go")], {}, { go: { provider: "opencode-go", fetched_at: now, session: { percent: 5, resets_at: now + H } } }, now, ctx);
    expect(row).toMatchObject({ provider: "opencode-go", via: "claude-profile", reading: "unknown", status: "no data", has_room: null, worst: null, windows: [], reason: "no usage key set", hint: "cast usage key set go" });
    expect(NO_USAGE_KEY_REASON).toBe("no usage key set");
    expect(row).not.toHaveProperty("session");
  });

  test("the provider comes from the profile's endpoint with no daemon reading at all", () => {
    const rows = buildGatewayUsageRows([prof("go"), prof("k", "kimi")], keyed("go"), {}, now, ctx);
    expect(rows.map((r) => [r.name, r.provider, r.reason])).toEqual([["go", "opencode-go", "not read by the daemon yet"], ["k", "kimi", "no usage key set"]]);
  });

  test("a key's own provider outranks the endpoint's", () => {
    const [row] = buildGatewayUsageRows([prof("custom", null)], { custom: km }, {}, now, ctx);
    expect(row).toMatchObject({ provider: "kimi", reason: "not read by the daemon yet" });
  });

  test("a key set after the daemon's no-key note, or for another provider than the reading, is not read yet", () => {
    const rows = buildGatewayUsageRows([prof("go"), prof("sw", "kimi")], { go: oc, sw: km }, {
      go: { provider: "opencode-go", fetched_at: now, reason: NO_USAGE_KEY_REASON },
      sw: { provider: "opencode-go", fetched_at: now, session: { percent: 3, resets_at: now + H } },
    }, now, ctx);
    for (const r of rows) {
      expect(r.reading).toBe("unknown");
      expect(r.reason).toBe("not read by the daemon yet");
      expect(r).not.toHaveProperty("session");
    }
  });

  test("a replaced key does not inherit the old key's reading or refusal until the daemon has read it again", () => {
    const refused = { go: { provider: "opencode-go" as const, fetched_at: now - 60_000, reason: "the gateway refused the key (HTTP 401)" } };
    const read = { go: { provider: "opencode-go" as const, fetched_at: now - 60_000, session: { percent: 40, resets_at: now + H } } };
    const newer = { go: { provider: "opencode-go" as const, set_at: now - 30_000 } };
    const older = { go: { provider: "opencode-go" as const, set_at: now - 120_000 } };
    for (const cache of [refused, read]) {
      const [afterKey] = buildGatewayUsageRows([prof("go")], newer, cache, now, ctx);
      expect(afterKey).toMatchObject({ reading: "unknown", reason: "not read by the daemon yet" });
      expect(afterKey).not.toHaveProperty("session");
    }
    // a key older than the reading changes nothing, and neither does a key with no set_at
    expect(buildGatewayUsageRows([prof("go")], older, refused, now, ctx)[0]!.reason).toContain("HTTP 401");
    expect(buildGatewayUsageRows([prof("go")], older, read, now, ctx)[0]).toMatchObject({ reading: "known", session: { percent: 40 } });
    expect(buildGatewayUsageRows([prof("go")], keyed("go"), refused, now, ctx)[0]!.reason).toContain("HTTP 401");
  });

  test("an unrecognized profile is listed with no windows and a reason, neither spent nor free", () => {
    const [row] = buildGatewayUsageRows([prof("custom", null)], {}, {}, now, ctx);
    expect(row).toMatchObject({ provider: "other", via: "claude-profile", reading: "unknown", status: "no data", has_room: null, worst: null, windows: [] });
    expect(row!.reason).toContain("no usage reader");
    expect(row).not.toHaveProperty("session");
    expect(row).not.toHaveProperty("hint");
  });

  test("on a remote device a gateway profile says usage is not read there, and an unrecognized one keeps its own reason", () => {
    const rows = buildGatewayUsageRows([prof("go"), prof("custom", null)], keyed("go"), { go: { provider: "opencode-go", fetched_at: now, session: { percent: 5 } } }, now, { remote: true });
    expect(rows[0]).toMatchObject({ provider: "opencode-go", reading: "unknown", reason: "usage is not read on a remote device" });
    expect(rows[0]).not.toHaveProperty("hint");
    expect(rows[1]!.reason).toContain("no usage reader");
  });

  test("a failed read, and a stale reading, are unknown", () => {
    const rows = buildGatewayUsageRows([prof("failed", "kimi"), prof("old")], { failed: km, old: oc }, {
      failed: { provider: "kimi", fetched_at: now, reason: "the gateway refused the key (HTTP 401)" },
      old: { provider: "opencode-go", fetched_at: now - GATEWAY_READING_STALE_MS - 1, session: { percent: 5, resets_at: now + H } },
    }, now, ctx);
    expect(rows.map((r) => [r.name, r.provider, r.reading])).toEqual([["failed", "kimi", "unknown"], ["old", "opencode-go", "unknown"]]);
    expect(rows[0]!.reason).toContain("HTTP 401");
    expect(rows[1]!.reason).toContain("stale");
    for (const r of rows) {
      expect(r).not.toHaveProperty("session");
      expect(r.has_room).toBeNull();
      expect(r.worst).toBeNull();
    }
  });

  test("a cache entry for a profile that is gone is not listed", () => {
    expect(buildGatewayUsageRows([], {}, { ghost: { provider: "kimi", fetched_at: now, session: { percent: 1 } } }, now, ctx)).toEqual([]);
  });
});

describe("loadLocalGatewayUsageRows", () => {
  let dir: string;
  const saved: Record<string, string | undefined> = {};
  beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), "gateway-rows-"));
    for (const k of ["CODECAST_DIR", "CODECAST_REMOTE_DEVICE", "HOME"]) saved[k] = process.env[k];
    process.env.CODECAST_DIR = path.join(dir, "codecast");
    fs.mkdirSync(process.env.CODECAST_DIR, { recursive: true });
    delete process.env.CODECAST_REMOTE_DEVICE;
    setRemoteMarkerForTests(false); // a host's own ~/.codecast/remote-device marker must not decide these
    resetClaudeConfigDirsCache();
  });
  afterEach(() => {
    for (const k of Object.keys(saved)) {
      if (saved[k] === undefined) delete process.env[k];
      else process.env[k] = saved[k];
    }
    fs.rmSync(dir, { recursive: true, force: true });
    setRemoteMarkerForTests(null);
    resetClaudeConfigDirsCache();
  });

  test("it joins the profiles on this machine with the key file and the daemon's cache, and never lists a token", async () => {
    // Profile discovery runs over the config dirs under $HOME.
    process.env.HOME = dir;
    fs.mkdirSync(path.join(dir, ".claude"));
    for (const [id, url] of [["go", "https://opencode.ai/zen/go"], ["kimi", "https://api.kimi.com/coding/"], ["custom", "https://llm.example.com"]] as const) {
      const d = path.join(dir, `.claude-${id}`);
      fs.mkdirSync(d, { recursive: true });
      fs.writeFileSync(path.join(d, ".claude.json"), "{}");
      fs.writeFileSync(path.join(d, "settings.json"), JSON.stringify({ env: { ANTHROPIC_BASE_URL: url, ANTHROPIC_AUTH_TOKEN: "sk-profile-token-NEVER" } }));
    }
    setUsageKey("claude-go", "opencode-go", "sk-usage-key-0123456789");
    fs.writeFileSync(path.join(process.env.CODECAST_DIR!, "gateway-usage.json"), JSON.stringify({ version: 1, profiles: { "claude-go": { provider: "opencode-go", fetched_at: Date.now(), session: { percent: 30, resets_at: Date.now() + H } } } }));
    const rows = await loadLocalGatewayUsageRows(Date.now());
    const by = Object.fromEntries(rows.map((r) => [r.name, r]));
    expect(by["claude-go"]).toMatchObject({ provider: "opencode-go", reading: "known", session: { percent: 30 } });
    expect(by["claude-kimi"]).toMatchObject({ provider: "kimi", reading: "unknown", reason: "no usage key set", hint: "cast usage key set claude-kimi" });
    expect(by["claude-custom"]).toMatchObject({ provider: "other", reading: "unknown" });
    const all = JSON.stringify(rows);
    expect(all).not.toContain("sk-profile-token-NEVER");
    expect(all).not.toContain("sk-usage-key-0123456789");
  });

  test("on a remote device a gateway profile is unknown for that reason", async () => {
    process.env.HOME = dir;
    process.env.CODECAST_REMOTE_DEVICE = "1";
    const d = path.join(dir, ".claude-go");
    fs.mkdirSync(path.join(dir, ".claude"));
    fs.mkdirSync(d, { recursive: true });
    fs.writeFileSync(path.join(d, ".claude.json"), "{}");
    fs.writeFileSync(path.join(d, "settings.json"), JSON.stringify({ env: { ANTHROPIC_BASE_URL: "https://opencode.ai/zen/go" } }));
    setUsageKey("claude-go", "opencode-go", "sk-usage-key-0123456789");
    const [row] = await loadLocalGatewayUsageRows(Date.now());
    expect(row).toMatchObject({ provider: "opencode-go", reading: "unknown", reason: "usage is not read on a remote device" });
  });
});

describe("in the shared listing", () => {
  test("gateway rows are grouped under their own headings after Claude and Codex, with the hint on the unknown line", async () => {
    const gateway = buildGatewayUsageRows([prof("go"), prof("nokey"), prof("custom", null)], { go: oc }, {
      go: { provider: "opencode-go", fetched_at: now, session: { percent: 30, resets_at: now + 2 * H } },
    }, now, ctx);
    const rows = await buildAllProviderUsage([{ name: "work", email: "w@x.com", active: true, usage: { fetched_at: now, session: { percent: 10, resets_at: now + H } } }], now, { codex: [], gateway });
    expect(rows.map((r) => `${r.provider}:${r.name}`)).toEqual(["claude:work", "opencode-go:go", "opencode-go:nokey", "other:custom"]);
    const lines = renderAccountUsage(rows, now, c).split("\n");
    expect(lines[0]).toBe("Claude");
    expect(lines).toContain("opencode-go (Claude profiles)");
    expect(lines).toContain("other (Claude profiles)");
    const text = lines.join("\n");
    expect(text).toContain("Session (5h) 30%");
    expect(text).toMatch(/nokey .*unknown: no usage key set.*cast usage key set nokey/);
    expect(text).toContain("unknown: no usage reader");
    expect(text).toContain("0 of 1 accounts are auto-switch targets");
    // the Claude footer sits above every other group
    expect(lines.findIndex((l) => l.includes("auto-switch targets"))).toBeLessThan(lines.indexOf("opencode-go (Claude profiles)"));
  });
});
