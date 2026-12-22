import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import * as fs from "fs";
import * as os from "os";
import * as path from "path";
import { STALE_ANSWER, buildExternalUsageRows, loadExternalUsageRows, mappingProblem, type ExternalRowInputs } from "./externalUsageRows";
import { pollExternalUsage } from "./externalUsage";
import { setUsageSource } from "./usageSources";
import type { ExternalReading } from "./externalUsage";
import { buildGatewayUsageRows } from "./gatewayUsageRows";
import { pointCodecastDir } from "./test-helpers/codecastDir";
import { buildAccountUsage, buildOtherProviderUsage, renderAccountUsage } from "./usageCommand";
import type { UsageSourceInfo } from "./usageSources";

const now = Date.parse("2026-12-22T12:00:00Z");
const H = 60 * 60 * 1000;
const M = 60_000;
const ctx = { remote: false };

const src = (name: string, maps_to: UsageSourceInfo["maps_to"], extra: Partial<UsageSourceInfo> = {}): UsageSourceInfo => ({ name, url: "https://usage.example.com/v1", maps_to, has_key: false, ...extra });
const agentSrc = (name = "mine", agent = "codex") => src(name, { kind: "agent", id: agent });
const profSrc = (name: string, profile: string) => src(name, { kind: "profile", id: profile });
const good = (accounts: ExternalReading["accounts"], fetched_at = now - M): ExternalReading => ({ fetched_at, accounts });
const inputs = (o: Partial<ExternalRowInputs>): ExternalRowInputs => ({ sources: [], cache: {}, profileIds: new Set(), keyedProfiles: new Set(), ...o });
const acct = (id: string, label: string, percent = 30, at = now) => ({ id, label, session: { percent, resets_at: at + 2 * H }, weekly: { percent: 10, resets_at: at + 50 * H } });

describe("rows for an agent source", () => {
  test("one known row per account, under the agent, tagged with the source and named by the label", () => {
    const rows = buildExternalUsageRows([], inputs({ sources: [agentSrc()], cache: { mine: good([acct("a", "Team seat"), acct("b", "Spare", 100)]) } }), now, ctx);
    expect(rows.map((r) => [r.provider, r.name, r.source, r.reading, r.status, r.worst])).toEqual([
      ["codex", "Team seat", "mine", "known", "headroom", 30],
      ["codex", "Spare", "mine", "known", "exhausted", 100],
    ]);
    expect(rows[0]).toMatchObject({ has_room: true, switch_target: false, active: false, session: { percent: 30 }, weekly: { percent: 10 } });
    expect(rows[0]).not.toHaveProperty("via");
    expect(rows[1]).toMatchObject({ has_room: false });
  });

  test("the built-in rows come first and are never replaced by an agent source's", () => {
    const builtIn = buildGatewayUsageRows([{ id: "go", provider: "opencode-go" }], {}, {}, now, ctx);
    const rows = buildExternalUsageRows(builtIn, inputs({ sources: [agentSrc("x", "claude")], profileIds: new Set(["go"]), cache: { x: good([acct("a", "Seat")]) } }), now, ctx);
    expect(rows.map((r) => r.name)).toEqual(["go", "Seat"]);
    expect(rows[0]).toMatchObject({ reason: "no usage key set" });
  });

  test("a failed, missing, stale or unexpected reading is unknown with its reason and no percent, never 0 or 100", () => {
    const cases: [Partial<ExternalRowInputs>, RegExp][] = [
      [{ cache: { mine: { fetched_at: now - M, reason: "timed out" } } }, /^timed out$/],
      [{ cache: { mine: { fetched_at: now - M, reason: "unexpected response: bad percent" } } }, /unexpected response/],
      [{ cache: {} }, /not read by the daemon yet/],
      [{ cache: { mine: good([acct("a", "Seat")], now - 31 * M) } }, /stale/],
      [{ cache: { mine: { fetched_at: now - M } } }, /no reading/],
    ];
    for (const [o, re] of cases) {
      const [row, ...rest] = buildExternalUsageRows([], inputs({ sources: [agentSrc()], ...o }), now, ctx);
      expect(rest).toEqual([]);
      expect(row).toMatchObject({ reading: "unknown", status: "no data", has_room: null, worst: null, windows: [], source: "mine" });
      expect(row!.reason).toMatch(re);
      expect(row).not.toHaveProperty("session");
      expect(row).not.toHaveProperty("hint");
      // `via` says the account is a Claude provider profile, which an agent source's never is.
      expect(row).not.toHaveProperty("via");
    }
  });

  test("a reading older than the source's last change was made with an earlier URL or key: not read yet", () => {
    const [row] = buildExternalUsageRows([], inputs({ sources: [agentSrc("mine", "codex")].map((s) => ({ ...s, set_at: now - M })), cache: { mine: good([acct("a", "Seat")], now - 2 * M) } }), now, ctx);
    expect(row).toMatchObject({ reading: "unknown", reason: "not read by the daemon yet" });
  });

  test("a window that rolled after the reading is unmeasured, the shared rule", () => {
    const rolled = { id: "a", label: "Seat", session: { percent: 80, resets_at: now - 5 * M } };
    const [row] = buildExternalUsageRows([], inputs({ sources: [agentSrc()], cache: { mine: good([rolled], now - 20 * M) } }), now, ctx);
    expect(row).toMatchObject({ reading: "unknown", worst: null });
    expect(row!.reason).toContain("reset after the last reading");
    expect(row!.windows.every((w) => w.percent === null)).toBe(true);
    expect(row).not.toHaveProperty("via");
  });

  test("an agent this build does not know says so, with the command that removes the source, instead of disappearing", () => {
    const [row] = buildExternalUsageRows([], inputs({ sources: [agentSrc("mine", "gpt-nine")], cache: { mine: good([acct("a", "Seat")]) } }), now, ctx);
    expect(row).toMatchObject({ provider: "other", name: "mine", reading: "unknown", source: "mine" });
    // the hint field is the command that would give the row a reading: removing the source is not that
    expect(row).not.toHaveProperty("hint");
    expect(row!.reason).toContain('unknown agent client "gpt-nine"');
    expect(row!.reason).toContain("codex");
    expect(row).not.toHaveProperty("session");
    expect(row).not.toHaveProperty("via");
  });

  test("on a remote device nothing is read, and the row says so", () => {
    const [row] = buildExternalUsageRows([], inputs({ sources: [agentSrc()], cache: { mine: good([acct("a", "Seat")]) } }), now, { remote: true });
    expect(row).toMatchObject({ provider: "codex", reading: "unknown", reason: "usage is not read on a remote device" });
    expect(row).not.toHaveProperty("via");
  });

  test("an entry the file holds but the policy refuses, and a file that cannot be read, are rows too", () => {
    const rows = buildExternalUsageRows([], inputs({ sources: [{ ...agentSrc("bad"), url: "", problem: "http is only allowed for localhost, 127.x.x.x and [::1]: use https for any other host" }], unreadable: "usage-sources.json is not a usable usage sources file: fix it or remove it" }), now, ctx);
    expect(rows.map((r) => [r.name, r.reading])).toEqual([["(usage sources)", "unknown"], ["bad", "unknown"]]);
    expect(rows[1]!.reason).toContain("http is only allowed");
    expect(rows[1]).not.toHaveProperty("hint");
    for (const row of rows) expect(row).not.toHaveProperty("via");
  });
});

describe("a source that serves an old answer", () => {
  let dir: string;
  let saved: string | undefined;
  beforeEach(() => {
    saved = process.env.CODECAST_DIR;
    dir = fs.mkdtempSync(path.join(os.tmpdir(), "external-stale-"));
    pointCodecastDir(dir);
  });
  afterEach(() => {
    if (saved === undefined) delete process.env.CODECAST_DIR;
    else process.env.CODECAST_DIR = saved;
    fs.rmSync(dir, { recursive: true, force: true });
  });

  // percent 100 with a reset an hour ago: the source's own cache. Read as a rolled window it would be 0% with room.
  const answer = { version: 1, accounts: [{ id: "a", label: "Seat", windows: [{ kind: "weekly", percent: 100, resets_at: new Date(now - H).toISOString() }] }, { id: "b", label: "Live", windows: [{ kind: "weekly", percent: 40, resets_at: new Date(now + 5 * H).toISOString() }] }] };

  test("from the response to the row it is unknown, never 0% and never room, and the other accounts are untouched", async () => {
    setUsageSource("team", { url: "https://usage.example.com/v1", maps_to: { kind: "agent", id: "codex" } }, now - H);
    const fetchImpl = (async () => new Response(JSON.stringify(answer))) as unknown as typeof fetch;
    const cache = await pollExternalUsage({ now, fetchImpl });
    const [source] = (await import("./usageSources")).listUsageSources().sources;
    const rows = buildExternalUsageRows([], inputs({ sources: [source!], cache }), now + M, ctx);
    const [seat, live] = rows;
    expect(seat).toMatchObject({ name: "Seat", reading: "unknown", status: "no data", has_room: null, worst: null, windows: [], reason: STALE_ANSWER });
    expect(seat).not.toHaveProperty("weekly");
    expect(seat).not.toHaveProperty("via");
    expect(JSON.stringify(seat)).not.toContain("100");
    expect(live).toMatchObject({ name: "Live", reading: "known", worst: 40 });
  });

  test("a profile source whose one account is stale is unknown too", async () => {
    const fetchImpl = (async () => new Response(JSON.stringify({ version: 1, accounts: [answer.accounts[0]] }))) as unknown as typeof fetch;
    setUsageSource("gw", { url: "https://usage.example.com/v1", maps_to: { kind: "profile", id: "go" } }, now - H);
    const cache = await pollExternalUsage({ now, fetchImpl, profileIds: new Set(["go"]), keyedProfiles: new Set() });
    const [source] = (await import("./usageSources")).listUsageSources().sources;
    const builtIn = buildGatewayUsageRows([{ id: "go", provider: "opencode-go" }], {}, {}, now, ctx);
    const [row] = buildExternalUsageRows(builtIn, inputs({ sources: [source!], profileIds: new Set(["go"]), cache }), now + M, ctx);
    expect(row).toMatchObject({ name: "go", via: "claude-profile", reading: "unknown", worst: null, reason: STALE_ANSWER, windows: [] });
    expect(row).not.toHaveProperty("weekly");
  });
});

describe("rows for a profile source", () => {
  const go = { id: "go", provider: "opencode-go" as const };
  const builtIn = (keyed = false) => buildGatewayUsageRows([go, { id: "plain", provider: null }], keyed ? { go: { provider: "opencode-go" } } : {}, {}, now, ctx);

  test("it replaces the profile's no-key row in place and keeps the profile's group", () => {
    const rows = buildExternalUsageRows(builtIn(), inputs({ sources: [profSrc("s", "go")], profileIds: new Set(["go", "plain"]), cache: { s: good([acct("only", "Whatever")]) } }), now, ctx);
    expect(rows.map((r) => r.name)).toEqual(["go", "plain"]);
    expect(rows[0]).toMatchObject({ provider: "opencode-go", via: "claude-profile", source: "s", reading: "known", status: "headroom", worst: 30 });
    expect(rows[1]).toMatchObject({ reading: "unknown" });
  });

  test("a profile whose endpoint no reader knows is read through its source", () => {
    const rows = buildExternalUsageRows(builtIn(), inputs({ sources: [profSrc("s", "plain")], profileIds: new Set(["go", "plain"]), cache: { s: good([acct("only", "x")]) } }), now, ctx);
    expect(rows[1]).toMatchObject({ name: "plain", provider: "other", via: "claude-profile", source: "s", reading: "known" });
  });

  test("a profile with a usage key of its own is read by that key: the built-in row stays and the source says it is not used", () => {
    const rows = buildExternalUsageRows(builtIn(true), inputs({ sources: [profSrc("s", "go")], profileIds: new Set(["go", "plain"]), keyedProfiles: new Set(["go"]), cache: { s: good([acct("only", "x", 99)]) } }), now, ctx);
    expect(rows[0]).toMatchObject({ name: "go", reason: "not read by the daemon yet" });
    expect(rows[0]).not.toHaveProperty("source");
    const shadow = rows.find((r) => r.source === "s")!;
    expect(shadow).toMatchObject({ name: "s", provider: "opencode-go", via: "claude-profile", reading: "unknown", worst: null });
    expect(shadow).not.toHaveProperty("hint");
    expect(shadow.reason).toContain("own usage key, which wins");
    expect(shadow).not.toHaveProperty("session");
  });

  test("a removed profile says so", () => {
    const [row] = buildExternalUsageRows([], inputs({ sources: [profSrc("s", "gone")], cache: { s: good([acct("a", "x")]) } }), now, ctx);
    expect(row).toMatchObject({ name: "s", reading: "unknown", source: "s" });
    expect(row).not.toHaveProperty("hint");
    expect(row!.reason).toBe('provider profile "gone" is not on this machine');
  });

  test("two sources for one profile: the first by name reads it, the other says so", () => {
    const rows = buildExternalUsageRows(builtIn(), inputs({ sources: [profSrc("a", "go"), profSrc("b", "go")], profileIds: new Set(["go"]), cache: { a: good([acct("x", "x")]), b: good([acct("x", "x", 99)]) } }), now, ctx);
    expect(rows.find((r) => r.name === "go")).toMatchObject({ source: "a", worst: 30 });
    expect(rows.find((r) => r.name === "b")!.reason).toContain("another source already reads profile");
  });

  test("several accounts: the one whose id is the profile's is its row, and without one the row is unknown", () => {
    const accounts = [acct("other", "Other", 90), acct("go", "Mine", 20)];
    const [hit] = buildExternalUsageRows(buildGatewayUsageRows([go], {}, {}, now, ctx), inputs({ sources: [profSrc("s", "go")], profileIds: new Set(["go"]), cache: { s: good(accounts) } }), now, ctx);
    expect(hit).toMatchObject({ name: "go", worst: 20, reading: "known" });
    const [miss] = buildExternalUsageRows(buildGatewayUsageRows([go], {}, {}, now, ctx), inputs({ sources: [profSrc("s", "go")], profileIds: new Set(["go"]), cache: { s: good([acct("a", "A"), acct("b", "B")]) } }), now, ctx);
    expect(miss).toMatchObject({ name: "go", reading: "unknown", worst: null });
    expect(miss!.reason).toContain('none has the id "go"');
  });

  test("a failed read replaces the no-key row with the failure's reason", () => {
    const [row] = buildExternalUsageRows(buildGatewayUsageRows([go], {}, {}, now, ctx), inputs({ sources: [profSrc("s", "go")], profileIds: new Set(["go"]), cache: { s: { fetched_at: now - M, reason: "the source refused the key (HTTP 401)" } } }), now, ctx);
    expect(row).toMatchObject({ name: "go", reading: "unknown", reason: "the source refused the key (HTTP 401)", source: "s", worst: null });
  });
});

describe("a source mapped to the claude agent", () => {
  const plain = new Proxy({}, { get: () => "" }) as Record<string, string>;
  const logins = () => buildAccountUsage([
    { name: "work", email: "a@x.test", active: true, usage: { fetched_at: now, session: { percent: 100, resets_at: now + H }, weekly: { percent: 50, resets_at: now + 50 * H } } },
    { name: "home", email: "b@x.test", usage: { fetched_at: now, session: { percent: 10, resets_at: now + H }, weekly: { percent: 5, resets_at: now + 50 * H } } },
  ] as never, now);
  const ext = () => buildExternalUsageRows([], inputs({ sources: [agentSrc("team", "claude")], cache: { team: good([acct("a", "Shared seat", 1), acct("b", "Other seat", 2)]) } }), now, ctx);

  test("keeps the row's provider and source, and keeps it out of the saved logins' group and count", () => {
    const rows = ext();
    expect(rows.map((r) => [r.provider, r.source, r.switch_target])).toEqual([["claude", "team", false], ["claude", "team", false]]);
    const text = renderAccountUsage([...logins(), ...rows], now, plain);
    // the footer counts the saved logins only
    expect(text).toMatch(/\d of 2 accounts are auto-switch targets/);
    expect(text).not.toMatch(/of 4 accounts/);
    const [loginPart, sourcePart] = text.split("Claude (usage sources)");
    expect(loginPart).toContain("work");
    expect(loginPart).not.toContain("Shared seat");
    expect(sourcePart).toContain("Shared seat");
    expect(sourcePart).toContain("Other seat");
    expect(sourcePart).not.toContain("auto-switch targets");
    expect(sourcePart).not.toContain("cast accounts");
  });

  test("with no saved logins the rows still list under their own heading, with no switch hints", () => {
    const text = renderAccountUsage(ext(), now, plain);
    expect(text.split("\n")[0]).toBe("Claude (usage sources)");
    expect(text).not.toContain("auto-switch");
    expect(text).not.toContain("cast accounts");
  });

  test("a source mapped to codex still lists with the Codex rows", () => {
    const rows = buildExternalUsageRows([], inputs({ sources: [agentSrc("team", "codex")], cache: { team: good([acct("a", "Shared seat")]) } }), now, ctx);
    expect(renderAccountUsage(rows, now, plain).split("\n")[0]).toBe("Codex");
  });
});

describe("mappingProblem", () => {
  test("says what is wrong with an agent or a profile that points at nothing, and null otherwise", () => {
    expect(mappingProblem({ maps_to: { kind: "agent", id: "codex" } }, new Set())).toBeNull();
    expect(mappingProblem({ maps_to: { kind: "agent", id: "toString" } }, new Set())).toContain("unknown agent client");
    expect(mappingProblem({ maps_to: { kind: "agent", id: "codecast" } }, new Set())).toContain("unknown agent client");
    expect(mappingProblem({ maps_to: { kind: "profile", id: "go" } }, new Set(["go"]))).toBeNull();
    expect(mappingProblem({ maps_to: { kind: "profile", id: "go" } }, new Set())).toContain("not on this machine");
  });
});

describe("from this machine's files", () => {
  let dir: string;
  let saved: string | undefined;
  beforeEach(() => {
    saved = process.env.CODECAST_DIR;
    dir = fs.mkdtempSync(path.join(os.tmpdir(), "external-rows-"));
    pointCodecastDir(dir);
  });
  afterEach(() => {
    if (saved === undefined) delete process.env.CODECAST_DIR;
    else process.env.CODECAST_DIR = saved;
    fs.rmSync(dir, { recursive: true, force: true });
  });

  const register = (fetched_at: number) => {
    fs.writeFileSync(path.join(dir, "usage-sources.json"), JSON.stringify({ version: 1, sources: { mine: { url: "https://usage.example.com/v1", key: ["usage", "source", "key", "0123456789"].join("-"), maps_to: { kind: "agent", id: "codex" }, set_at: fetched_at - H } } }));
    fs.writeFileSync(path.join(dir, "external-usage.json"), JSON.stringify({ version: 1, sources: { mine: { fetched_at, accounts: [acct("a", "Team seat", 30, fetched_at)] } } }));
  };

  test("cast usage --all lists a registered source's rows beside the built-in ones, and no key reaches them", async () => {
    const t = Date.now();
    register(t - M);
    const rows = await buildOtherProviderUsage(t, { codex: [] });
    const mine = rows.filter((r) => r.source === "mine");
    expect(mine).toHaveLength(1);
    expect(mine[0]).toMatchObject({ provider: "codex", name: "Team seat", reading: "known", worst: 30 });
    expect(JSON.stringify(rows)).not.toContain("0123456789");
    const text = renderAccountUsage(mine, t, new Proxy({}, { get: () => "" }) as Record<string, string>);
    expect(text).toContain("Team seat");
    expect(text).toContain("via mine");
  });

  test("rows a caller passes in are not mixed with this machine's sources, and none registered changes nothing", async () => {
    const t = Date.now();
    register(t - M);
    expect((await buildOtherProviderUsage(t, { codex: [], gateway: [] })).filter((r) => r.source)).toEqual([]);
    fs.rmSync(path.join(dir, "usage-sources.json"));
    const builtIn = [{ provider: "kimi" } as never];
    expect(await loadExternalUsageRows(builtIn, t)).toBe(builtIn);
  });
});
