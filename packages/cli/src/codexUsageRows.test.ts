import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import * as fs from "fs";
import * as os from "os";
import * as path from "path";
import { buildAllProviderUsage, buildUsageReport, renderAccountUsage, renderUsageReport, withOtherProviders } from "./usageCommand";
import { buildCodexUsageRows, loadLocalCodexUsageProfiles } from "./codexUsageRows";
import { invalidateCodexAccountsCache, profileDir } from "./codexAccounts";
import { CcAccountError, switchProfile } from "./ccAccounts";

const now = 1_800_000_000_000;
const H = 60 * 60 * 1000;
const c = { dim: "", reset: "", cyan: "", red: "", yellow: "", green: "" };

const snap = (session: number | null, weekly: number | null, extra: Record<string, unknown> = {}) => ({
  fetched_at: now - 60_000,
  ...(session == null ? {} : { session: { percent: session, resets_at: now + 2 * H } }),
  ...(weekly == null ? {} : { weekly: { percent: weekly, resets_at: now + 30 * H } }),
  ...extra,
});

describe("buildCodexUsageRows", () => {
  test("a Codex row carries the provider, its windows and the same status words as a Claude row", () => {
    const rows = buildCodexUsageRows([
      { name: "main", email: "m@x.com", active: true, usage: snap(40, 12, { credits: { has_credits: true, balance: "5" } }) },
      { name: "spare", email: "s@x.com", usage: snap(0, 3) },
      { name: "spent", email: "p@x.com", usage: snap(100, 60) },
    ], now);
    expect(rows.map((r) => [r.provider, r.name, r.status, r.reading])).toEqual([
      ["codex", "main", "active", "known"],
      ["codex", "spare", "headroom", "known"],
      ["codex", "spent", "exhausted", "known"],
    ]);
    expect(rows[0]!.session).toEqual({ percent: 40, resets_at: now + 2 * H });
    expect(rows[0]!.weekly).toEqual({ percent: 12, resets_at: now + 30 * H });
    expect(rows[0]!.windows.map((w) => w.label)).toEqual(["Session (5h)", "Week (7d)"]);
    expect(rows[0]!.credits).toEqual({ has_credits: true, balance: "5" });
    expect(rows[0]).not.toHaveProperty("monthly");
    expect(rows[2]!.has_room).toBe(false);
    expect(rows[1]!.has_room).toBe(true);
    // auto-switch is a Claude mechanism: no Codex row is one of its targets
    expect(rows.every((r) => r.switch_target === false)).toBe(true);
  });

  test("a plan with only a weekly window has no session slot", () => {
    const [row] = buildCodexUsageRows([{ name: "wk", usage: snap(null, 22) }], now);
    expect(row!.weekly?.percent).toBe(22);
    expect(row).not.toHaveProperty("session");
  });

  test("a profile with no reading is unknown with a reason, never 0% or 100%", () => {
    const [row] = buildCodexUsageRows([{ name: "fresh", email: "f@x.com" }], now);
    expect(row).toMatchObject({ provider: "codex", reading: "unknown", status: "no data", worst: null, has_room: null, windows: [] });
    expect(row!.reason).toContain("no Codex usage reading");
    expect(row).not.toHaveProperty("session");
    expect(row).not.toHaveProperty("weekly");
  });

  test("a reading that carries no limit windows is unknown", () => {
    const [row] = buildCodexUsageRows([{ name: "bare", usage: snap(null, null, { credits: { has_credits: true, unlimited: true } }) }], now);
    expect(row!.reading).toBe("unknown");
    expect(row!.reason).toContain("no limit windows");
    expect(row!.has_room).toBeNull();
  });
});

describe("buildCodexUsageRows: stale readings, failed probes and dead logins", () => {
  // 48h-old snapshot at 100% of a week that reset 24h ago
  const old = { fetched_at: now - 48 * H, weekly: { percent: 100, resets_at: now - 24 * H } };
  const row = (p: Record<string, unknown>) => buildCodexUsageRows([{ name: "cx", email: "c@x.com", ...p }], now)[0]!;

  test("a week that reset after the last reading is unknown, not 0% with headroom", () => {
    const r = row({ usage: old });
    expect(r).toMatchObject({ reading: "unknown", status: "no data", has_room: null, worst: null });
    expect(r).not.toHaveProperty("weekly");
    expect(r.windows[0]).toMatchObject({ percent: null });
    expect(r.reason).toContain("Week (7d)");
    expect(r.reason).toContain("reset after the last reading");
  });

  test("a failed probe newer than the snapshot makes the row unknown and names the failure", () => {
    const live = snap(10, 10);
    const r = row({ usage: live, retry: { retry_at: now + H, failures: 2, reason: "HTTP 401", failed_at: now - 1000 } });
    expect(r).toMatchObject({ reading: "unknown", status: "no data", has_room: null, worst: null });
    expect(r.reason).toContain("HTTP 401");
  });

  test("a failure the snapshot is newer than does not hide the reading", () => {
    const r = row({ usage: snap(10, 10), retry: { retry_at: now + H, failures: 2, reason: "HTTP 401", failed_at: now - H } });
    expect(r).toMatchObject({ reading: "known", status: "headroom" });
  });

  test("the daemon's agreed 'no session window on this plan' note is not a failure", () => {
    const r = row({ usage: snap(null, 10), retry: { retry_at: now + H, failures: 0, reason: "no session window on this plan", failed_at: now } });
    expect(r).toMatchObject({ reading: "known", status: "headroom" });
  });

  test("a login that is no longer usable is unknown with its own status, whatever the snapshot says", () => {
    const r = row({ usage: snap(10, 10), loginUsable: false });
    expect(r).toMatchObject({ reading: "unknown", status: "login expired", has_room: null, worst: null });
    expect(r.reason).toContain("sign in");
    expect(r).not.toHaveProperty("weekly");
    expect(r).not.toHaveProperty("session");
    // a fresh snapshot under a dead login keeps its windows listed, with no number
    expect(r.windows.map((w) => w.percent)).toEqual([null, null]);
    expect(r.windows.some((w) => w.resets_at !== undefined)).toBe(false);
  });

  test("an unknown row carries no credit balance read from the snapshot it distrusts", () => {
    const withCredits = snap(10, 10, { credits: { has_credits: true, balance: "5" } });
    expect(row({ usage: withCredits, loginUsable: false })).not.toHaveProperty("credits");
    expect(row({ usage: withCredits })).toMatchObject({ credits: { has_credits: true, balance: "5" } });
  });

  test("an active row keeps status active, still unknown with the reason", () => {
    const r = row({ active: true, usage: snap(10, 10), loginUsable: false });
    expect(r).toMatchObject({ status: "active", reading: "unknown", has_room: null });
  });

  test("the listing prints the reason, never headroom or a percent", () => {
    const text = renderAccountUsage(buildCodexUsageRows([{ name: "cx", usage: snap(10, 10), loginUsable: false }], now), now, c);
    expect(text).toContain("unknown: ");
    expect(text).not.toContain("headroom");
    expect(text).not.toContain("10%");
    const json = JSON.parse(JSON.stringify(buildCodexUsageRows([{ name: "cx", usage: snap(10, 10), loginUsable: false }], now)))[0];
    expect(json).toMatchObject({ reading: "unknown", status: "login expired", worst: null, has_room: null });
    expect(JSON.stringify(json)).not.toMatch(/"percent":\s*\d/);
    expect(json).not.toHaveProperty("session");
  });
});

describe("buildAllProviderUsage", () => {
  test("Claude rows first, then the other providers, and the footer counts only Claude accounts", async () => {
    const claude = [
      { name: "work", email: "w@x.com", active: true, usage: snap(10, 10) },
      { name: "spare", email: "s@x.com", usage: snap(0, 5) },
    ];
    const rows = await buildAllProviderUsage(claude, now, { codex: [{ name: "cx", email: "c@x.com", active: true, usage: snap(50, 20) }], gateway: [] });
    expect(rows.map((r) => `${r.provider}:${r.name}`)).toEqual(["claude:work", "claude:spare", "codex:cx"]);
    const text = renderAccountUsage(rows, now, c);
    expect(text).toContain("1 of 2 accounts are auto-switch targets");
    expect(text).toContain("continue now on work, the account in use");
    expect(text).toContain("Codex");
    expect(text).toContain("cx");
  });

  test("rows are grouped by provider, Claude first under its own heading, the hints under Claude only", async () => {
    const rows = await buildAllProviderUsage(
      [{ name: "work", email: "w@x.com", active: true, usage: snap(10, 10) }, { name: "spare", email: "s@x.com", usage: snap(0, 5) }],
      now,
      { codex: [{ name: "cx", active: true, usage: snap(50, 20) }, { name: "cx-spare", usage: snap(1, 1) }], gateway: [] },
    );
    const lines = renderAccountUsage(rows, now, c).split("\n");
    expect(lines[0]).toBe("Claude");
    const codexAt = lines.indexOf("Codex");
    expect(codexAt).toBeGreaterThan(lines.findIndex((l) => l.includes("auto-switch targets")));
    expect(lines.slice(codexAt).join("\n")).not.toContain("cast accounts");
    expect(lines.slice(codexAt).join("\n")).not.toContain("auto-switch");
    expect(lines.filter((l) => l.includes("cast accounts")).join("\n")).not.toMatch(/cx/);
  });

  test("a spent Claude pool is not helped by a Codex row with room: the hint never names it", async () => {
    const spent = { fetched_at: now, session: { percent: 100, resets_at: now + H }, weekly: { percent: 50, resets_at: now + 30 * H } };
    const rows = await buildAllProviderUsage([{ name: "work", email: "w@x.com", active: true, usage: spent }], now, { codex: [{ name: "cx-free", usage: snap(0, 0) }], gateway: [] });
    const text = renderAccountUsage(rows, now, c);
    expect(text).toContain("0 of 1 accounts are auto-switch targets");
    expect(text).not.toContain("cast accounts use");
    expect(rows.find((r) => r.name === "cx-free")).toMatchObject({ provider: "codex", switch_target: false });
  });

  test("an unknown row shows its reason in the human listing", async () => {
    const rows = await buildAllProviderUsage([], now, { codex: [{ name: "fresh" }], gateway: [] });
    const text = renderAccountUsage(rows, now, c);
    expect(text).toContain("fresh");
    expect(text).toContain("unknown");
    expect(text).toContain("no Codex usage reading");
  });

  test("a machine with only another provider's rows still prints them under that provider's heading", async () => {
    const rows = await buildAllProviderUsage([], now, { codex: [{ name: "cx", active: true, usage: snap(50, 20) }] });
    const lines = renderAccountUsage(rows, now, c).split("\n");
    expect(lines[0]).toBe("Codex");
    expect(lines[1]).toContain("cx");
    expect(lines.join("\n")).not.toContain("auto-switch");
  });
});

describe("cast usage (active account report)", () => {
  test("withOtherProviders puts the other providers' rows under providers, and the Claude fields stay as they were", async () => {
    const report = buildUsageReport([{ name: "work", email: "w@x.com", active: true, usage: snap(10, 10) }], now, null);
    expect(report).not.toHaveProperty("providers");
    const merged = await withOtherProviders(report, { codex: [{ name: "cx", active: true, usage: snap(50, 20) }], gateway: [] });
    expect(merged.providers?.map((r) => `${r.provider}:${r.name}`)).toEqual(["codex:cx"]);
    expect({ ...merged, providers: undefined }).toEqual({ ...report, providers: undefined });
    const text = renderUsageReport(merged, c);
    expect(text).toContain("work");
    expect(text.split("\n")).toContain("Codex");
    expect(text).toContain("cx");
    expect(JSON.parse(JSON.stringify(merged)).providers[0]).toMatchObject({ provider: "codex", reading: "known" });
  });

  test("withOtherProviders adds no providers key when the machine has none", async () => {
    const report = buildUsageReport([{ name: "work", active: true, usage: snap(10, 10) }], now, null);
    expect(await withOtherProviders(report, { codex: [], gateway: [] })).toBe(report);
  });

  test("with no Claude account, the other providers are still listed", async () => {
    const report = await withOtherProviders(buildUsageReport([], now, null), { codex: [{ name: "cx", active: true, usage: snap(50, 20) }], gateway: [] });
    const text = renderUsageReport(report, c);
    expect(text).toContain("cx");
  });
});

describe("loadLocalCodexUsageProfiles", () => {
  let dir: string;
  let codexHome: string;
  const saved: Record<string, string | undefined> = {};

  const idToken = (claims: Record<string, unknown>) => {
    const enc = (o: unknown) => Buffer.from(JSON.stringify(o)).toString("base64url");
    return `${enc({ alg: "RS256" })}.${enc(claims)}.sig`;
  };
  const auth = (email: string, accountId: string) =>
    JSON.stringify({
      auth_mode: "chatgpt",
      tokens: { id_token: idToken({ email }), access_token: "at", refresh_token: "rt", account_id: accountId },
      last_refresh: "2026-07-30T00:00:00Z",
    });

  beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), "codex-usage-rows-"));
    codexHome = path.join(dir, "codex-home");
    fs.mkdirSync(codexHome, { recursive: true });
    for (const k of ["CODECAST_DIR", "CODECAST_CODEX_HOME"]) saved[k] = process.env[k];
    process.env.CODECAST_DIR = path.join(dir, "codecast");
    process.env.CODECAST_CODEX_HOME = codexHome;
    fs.mkdirSync(process.env.CODECAST_DIR, { recursive: true });
    invalidateCodexAccountsCache();
  });
  afterEach(() => {
    for (const k of Object.keys(saved)) {
      if (saved[k] === undefined) delete process.env[k];
      else process.env[k] = saved[k];
    }
    fs.rmSync(dir, { recursive: true, force: true });
  });

  const write = (name: string, value: unknown) =>
    fs.writeFileSync(path.join(process.env.CODECAST_DIR!, name), JSON.stringify(value));

  test("reads the snapshot the daemon keeps and marks the live login active", () => {
    fs.writeFileSync(path.join(codexHome, "auth.json"), auth("m@x.com", "acct-1"));
    write("codex-accounts.json", { profiles: { main: { email: "m@x.com", account_id: "acct-1", plan: "pro" }, other: { email: "o@x.com", account_id: "acct-2" } } });
    write("codex-usage-accounts.json", { accounts: { "acct-1": snap(30, 15, { plan_type: "prolite" }) } });
    const profiles = loadLocalCodexUsageProfiles();
    expect(profiles.map((p) => [p.name, !!p.active, !!p.usage])).toEqual([["main", true, true], ["other", false, false]]);
    expect(profiles[0]!.plan).toBe("prolite");
  });

  test("the live login with no saved profile is listed as the active login", () => {
    fs.writeFileSync(path.join(codexHome, "auth.json"), auth("m@x.com", "acct-1"));
    write("codex-usage-accounts.json", { accounts: { "acct-1": snap(30, 15) } });
    const profiles = loadLocalCodexUsageProfiles();
    expect(profiles).toHaveLength(1);
    expect(profiles[0]).toMatchObject({ name: "(active login)", email: "m@x.com", active: true });
    expect(profiles[0]!.usage?.weekly?.percent).toBe(15);
  });

  test("carries the daemon's recorded probe failure and whether a saved login is usable, never the login itself", () => {
    fs.writeFileSync(path.join(codexHome, "auth.json"), auth("m@x.com", "acct-1"));
    write("codex-accounts.json", { profiles: { main: { email: "m@x.com", account_id: "acct-1" }, other: { email: "o@x.com", account_id: "acct-2" }, signedout: { email: "s@x.com", account_id: "acct-3" } } });
    write("codex-usage-accounts.json", {
      accounts: { "acct-1": snap(30, 15), "acct-2": snap(1, 1), "acct-3": snap(2, 2) },
      backend_retries: { "acct-1": { retry_at: now + H, failures: 2, reason: "HTTP 401", failed_at: now } },
    });
    fs.mkdirSync(profileDir("other"), { recursive: true });
    fs.writeFileSync(path.join(profileDir("other"), "auth.json"), auth("o@x.com", "acct-2"));
    fs.mkdirSync(profileDir("signedout"), { recursive: true });
    fs.writeFileSync(path.join(profileDir("signedout"), "auth.json"), JSON.stringify({ OPENAI_API_KEY: "sk-test-not-a-real-key" }));
    const profiles = loadLocalCodexUsageProfiles();
    const by = Object.fromEntries(profiles.map((p) => [p.name, p]));
    expect(by.main!.retry).toMatchObject({ reason: "HTTP 401", failures: 2 });
    expect(by.main!.loginUsable).toBe(true);
    expect(by.other!.loginUsable).toBe(true);
    expect(by.signedout!.loginUsable).toBe(false);
    expect(JSON.stringify(profiles)).not.toContain("sk-test");
    expect(JSON.stringify(profiles)).not.toContain('"rt"');
  });

  test("a machine without Codex lists nothing", () => {
    expect(loadLocalCodexUsageProfiles()).toEqual([]);
  });

  test("a corrupt index lists nothing instead of throwing", () => {
    fs.writeFileSync(path.join(process.env.CODECAST_DIR!, "codex-accounts.json"), "{not json");
    expect(loadLocalCodexUsageProfiles()).toEqual([]);
  });
});

// Existing behaviour, pinned here because `--all` now lists other providers: it passes without this change.
describe("cast accounts use resolves Claude profiles only (existing behaviour guard)", () => {
  test("a Codex profile name is not a Claude account", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "accounts-use-"));
    const saved = process.env.CODECAST_DIR;
    process.env.CODECAST_DIR = dir;
    try {
      fs.writeFileSync(path.join(dir, "codex-accounts.json"), JSON.stringify({ profiles: { work: { email: "c@x.com", account_id: "acct-9" } } }));
      await expect(switchProfile("work")).rejects.toThrow(CcAccountError);
    } finally {
      if (saved === undefined) delete process.env.CODECAST_DIR;
      else process.env.CODECAST_DIR = saved;
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});
