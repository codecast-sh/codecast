/** What a laptop's copies do per machine, through the real functions and a stand-in ssh that runs each command in a throwaway home. */
import { afterEach, beforeEach, describe, expect, setDefaultTimeout, test } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { credentialPushHosts, hostReservations, patchHost, reachableRemoteHosts, readHosts, registryLockPath, toRemoteHost, writeHosts, type CloudHost } from "../browser/cloudHost";
import { mirrorHomeToHost, runMirrorTick } from "../cloud/mirror/push";
import { startStandaloneMirror } from "../cloud/mirror/runner";
import { mirrorForPrepare, readyHostHome, type ReadyHostHomeOptions } from "../cloud/prepare";
import { syncChoice } from "../hosts/syncChoice";
import { AGENT_AUTH_SOURCES, collectAgentAuthBundle, TOOL_AUTH_SOURCES } from "./agentAuth";
import { AGENT_AUTH_RECEIVER } from "./agentAuthReceiver.py";
import { credentialPushScript, replaceFromStdin } from "./credentialPush";
import { functionBlock } from "../test-helpers/sourceRegion";
import { writeProviderKeyStore } from "../providerKeyStore";
import { deviceLabel } from "./device";
import { CLEAR_KEYS } from "./keysClear.py";
import { LoginRounds, readKeyStore } from "./loginRounds";
import { takeCopies } from "./recordsCounts";
import { copiesTo, withReservation } from "./recordsHost";
import { copyAgentAuthToRemote, copyAgentAuthToRemoteAsync, copyCredentialToRemote, copyCredentialToRemoteAsync, copyProviderKeysToRemoteAsync, ensureRemoteCodexTrust, shq, sshBase, sshDestination, type RemoteHost } from "./session-move";
import { SHARED_HOST_PUSH_GUARD } from "./sharedHostGuard";

// The copies start dozens of real shells and Pythons, which take seconds on a
// busy host. A test cut off midway goes on copying into the next one's home.
setDefaultTimeout(60_000);

const READ = Date.parse("2026-12-01T00:00:00Z");
let dir: string, there: string, saved: NodeJS.ProcessEnv;

const CRED = JSON.stringify({ claudeAiOauth: { accessToken: "made-up-access", refreshToken: "made-up-refresh", expiresAt: Date.now() + 3_600_000, scopes: ["user:inference"] } });
/** A sign-in of an MCP server the machine made for itself, in the file its Claude login is in. */
const OWN = { mcpOAuth: { notion: { accessToken: "its own" } } };
const OLDER = JSON.stringify({ claudeAiOauth: { accessToken: "older" }, ...OWN });
const entry = (id: string, more: Partial<CloudHost> = {}): CloudHost => ({ id, provider: "aws", region: "us-west-2", user: "ubuntu", keyPath: "/k", platform: "linux", address: `198.51.100.${id.slice(2)}`, reservationReadAt: READ, ...more });
const ordinary = entry("i-1"), records = entry("i-2", { reservedFor: "records, until further notice" }), ci = entry("i-3", { reservedFor: "ci: pool" });
const row = (id: string, reserved_for?: string) => ({ device_id: `d-${id}`, reserved_for, cloud_host: { instance_id: id } });
const offline = async () => { throw new Error("offline"); };

beforeEach(() => {
  saved = { ...process.env };
  dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "records-host-")));
  there = path.join(dir, "there");
  const bin = path.join(dir, "bin"), home = path.join(dir, "home");
  for (const p of [path.join(there, ".claude"), path.join(there, ".codecast"), bin, path.join(home, ".codecast"), path.join(home, ".claude"), path.join(dir, "calls")]) fs.mkdirSync(p, { recursive: true });
  // Keeps each call's arguments and input, then runs the command as the machine would.
  fs.writeFileSync(path.join(bin, "ssh"), `#!/bin/bash
c=$(mktemp -d "${dir}/calls/XXXXXX"); printf '%s\\0' "$@" > "$c/argv"; cat > "$c/input"
HOME="${there}" CODECAST_NO_AUTO_UPDATE=1 /bin/bash -c "\${@: -1}" < "$c/input"
`, { mode: 0o755 });
  process.env.PATH = `${bin}:${process.env.PATH}`;
  process.env.HOME = home;
  process.env.CODECAST_DIR = path.join(home, ".codecast");
  delete process.env.CODEX_HOME;
  fs.writeFileSync(path.join(home, ".claude", ".credentials.json"), CRED);
  writeHosts([ordinary, records, ci]);
});
afterEach(() => {
  for (const key of Object.keys(process.env)) if (!(key in saved)) delete process.env[key];
  Object.assign(process.env, saved);
  fs.rmSync(dir, { recursive: true, force: true });
});

const calls = () => fs.readdirSync(path.join(dir, "calls")).map((n) => ({
  argv: fs.readFileSync(path.join(dir, "calls", n, "argv"), "utf-8").split("\0").slice(0, -1), input: fs.readFileSync(path.join(dir, "calls", n, "input"), "utf-8"),
}));
const only = () => { const c = calls(); expect(c).toHaveLength(1); fs.rmSync(path.join(dir, "calls"), { recursive: true }); fs.mkdirSync(path.join(dir, "calls")); return c[0]!; };
const bundle = { origin: { user_id: "U", device_id: "D", pushed_at: "t" }, files: [{ path: "~/.grok/auth.json", content: "g", mode: 0o600 }], absent: [], codexTrustPaths: ["/x"], claudeEnv: {} };
const mode = (h: RemoteHost) => copiesTo(h).signIns;

describe("which machine only gets renewals", () => {
  test("a host in hand keeps its label when the registry has since moved on to another address", () => {
    const inHand = toRemoteHost(records);
    writeHosts([{ ...records, address: "198.51.100.77", reservedFor: undefined }]);
    expect(mode(inHand)).toBe("renewals");
  });

  test("by its label; a CI machine and any other are answered as before", () => {
    expect([ordinary, records, ci].map((h) => copiesTo(toRemoteHost(h)))).toMatchObject([{ signIns: "all", home: true }, { signIns: "renewals", home: false, why: expect.stringContaining("records, until further notice") }, { signIns: "none", home: true }]);
  });

  test("a reservation that cannot be read: the last known one counts", async () => {
    for (const [id, want] of [["i-1", "all"], ["i-2", "renewals"], ["i-3", "none"]] as const) {
      const host = await withReservation(toRemoteHost(readHosts().find((h) => h.id === id)!), offline);
      expect(mode(host)).toBe(want);
      expect(mode({ ...host, reservedFor: undefined, reservationKnown: undefined })).toBe(want);
    }
    const reachable = (await hostReservations(offline, Date.now() + 400 * 86_400_000)).map((r) => mode(toRemoteHost(r.host)));
    expect(reachable).toEqual(["all", "renewals", "none"]);
  });

  test("never read counts as records until the server has answered once, with a row or without one", async () => {
    // What an older release wrote: no label and no time either.
    writeHosts([entry("i-1", { reservationReadAt: undefined }), entry("i-4", { reservationReadAt: undefined })]);
    const [a, b] = readHosts().map(toRemoteHost) as [RemoteHost, RemoteHost];
    expect(copiesTo(await withReservation(a, offline))).toMatchObject({ signIns: "renewals", home: false, why: expect.stringContaining("could not be read yet") });
    expect(mode(await withReservation(a, async () => [row("i-1")]))).toBe("all");
    expect(mode(await withReservation(b, async () => [row("i-1")]))).toBe("all");
    // Now both are on record, for a later push with the server away.
    expect([mode(await withReservation(a, offline)), mode(await withReservation(b, offline))]).toEqual(["all", "all"]);
    expect(readHosts().map((h) => [!!h.reservationReadAt, !!h.reservationAskedAt])).toEqual([[true, false], [false, true]]);
  });

  test("a never-read host from the registry only gets renewals when the registry is gone or has moved on; one built by hand gets everything", async () => {
    const cloud = entry("i-1", { reservationReadAt: undefined });
    const inHand = toRemoteHost(cloud), byHand: RemoteHost = { address: cloud.address!, user: "ubuntu", keyPath: "/k", remoteBaseDir: "/home/ubuntu/work" };
    for (const registry of [[], [{ ...cloud, address: "198.51.100.77" }]]) {
      writeHosts(registry);
      expect(copiesTo(await withReservation(inHand, offline))).toMatchObject({ signIns: "renewals", home: false });
      expect(copiesTo(await withReservation(byHand, offline))).toEqual({ signIns: "all", home: true });
    }
    // Read before as not reserved, it gets everything, registry or none.
    expect(mode(toRemoteHost(ordinary))).toBe("all");
  });

  test("an error, a server that never answers and the empty list of a signed-out laptop are no answer", async () => {
    writeHosts([entry("i-1", { reservationReadAt: undefined })]);
    const host = toRemoteHost(readHosts()[0]!);
    let reply: () => Response | Promise<Response> = () => Response.json({}, { status: 503 });
    const server = Bun.serve({ port: 0, idleTimeout: 30, fetch: () => reply() });
    fs.writeFileSync(path.join(process.env.CODECAST_DIR!, "config.json"), JSON.stringify({ auth_token: "made-up", convex_url: `http://127.0.0.1:${server.port}` }));
    try {
      expect(mode(await withReservation(host))).toBe("renewals");
      reply = () => Response.json({ status: "error", errorMessage: "Unauthorized", logLines: [] }, { status: 560 });
      expect(mode(await withReservation(host))).toBe("renewals");
      reply = () => Response.json({ status: "success", value: [], logLines: [] });
      expect(mode(await withReservation(host))).toBe("renewals");
      reply = () => new Promise(() => {});
      expect(mode(await withReservation(host))).toBe("renewals");
      expect(readHosts()[0]).toEqual(entry("i-1", { reservationReadAt: undefined }));
      reply = () => Response.json({ status: "success", value: [row("i-1")], logLines: [] });
      expect(mode(await withReservation(host))).toBe("all");
    } finally { server.stop(true); }
  }, 30_000);

  test("of several device rows of one machine, a records label counts whichever comes first", async () => {
    for (const labels of [["build line", "records"], ["records", "build line"], [undefined, "records"]]) {
      expect(mode(await withReservation(toRemoteHost(ordinary), async () => labels.map((l) => row("i-1", l))))).toBe("renewals");
      expect(readHosts()[0]!.reservedFor).toBe("records");
    }
  });

  test("a label set or removed on the server holds from the next push on, also when the registry cannot be written", async () => {
    expect(mode(await withReservation(toRemoteHost(records), async () => [row("i-2")]))).toBe("all");
    expect(readHosts()[1]!.reservedFor).toBeUndefined();
    const held = setInterval(() => fs.writeFileSync(registryLockPath(), "999999"), 200);
    fs.writeFileSync(registryLockPath(), "999999");
    try {
      expect(mode(await withReservation(toRemoteHost(ordinary), async () => [row("i-1", "records")]))).toBe("renewals");
    } finally { clearInterval(held); fs.rmSync(registryLockPath(), { force: true }); }
  });

  test("a host built without the registry gets the label of the entry at its address; an unregistered one gets everything", () => {
    const mac = (address: string): RemoteHost => ({ address, user: "m1", keyPath: "/k", remoteBaseDir: "/Users/m1/work" });
    patchHost("i-1", { tailnet: { ip: "100.64.0.9", name: "n", checkedAt: 1 }, reservedFor: "records" });
    expect([records.address!, "100.64.0.9", ordinary.address!, "203.0.113.9"].map((a) => mode(mac(a)))).toEqual(["renewals", "renewals", "renewals", "all"]);
  });
});

describe("the login copies", () => {
  test("every other machine gets exactly what it got before", async () => {
    for (const cloud of [ordinary, ci]) {
      const host = toRemoteHost(cloud);
      const sent = (command: string) => [...sshBase(host), sshDestination(host), command];
      const login = sent(`${SHARED_HOST_PUSH_GUARD}${credentialPushScript(deviceLabel())}`);
      expect(copyCredentialToRemote(host)).toEqual({ pushed: true, cred: CRED });
      expect(only()).toEqual({ argv: login, input: CRED });
      expect(await copyCredentialToRemoteAsync(host)).toEqual({ pushed: true, cred: CRED });
      expect(only()).toEqual({ argv: login, input: CRED });
      expect(await copyProviderKeysToRemoteAsync(host, '{"openai":"k"}')).toEqual({ pushed: true });
      expect(only()).toEqual({ argv: sent(`${SHARED_HOST_PUSH_GUARD}${replaceFromStdin("~/.codecast", "provider-keys.json")}`), input: '{"openai":"k"}' });
      for (const none of [null, "{}\n"]) {
        expect(await copyProviderKeysToRemoteAsync(host, none)).toEqual({ pushed: true });
        expect(only()).toEqual({ argv: sent(`${SHARED_HOST_PUSH_GUARD}${CLEAR_KEYS}`), input: "" });
        expect(fs.existsSync(path.join(there, ".codecast", "provider-keys.json"))).toBe(false);
      }
      const agents = { argv: sent(`${SHARED_HOST_PUSH_GUARD}umask 077; python3 -B -c ${shq(AGENT_AUTH_RECEIVER)}`), input: JSON.stringify(bundle) };
      expect(copyAgentAuthToRemote(host, bundle)).not.toHaveProperty("said");
      expect(only()).toEqual(agents);
      await copyAgentAuthToRemoteAsync(host, bundle);
      expect(only()).toEqual(agents);
      expect(ensureRemoteCodexTrust(host, "/w", { userId: "U", deviceId: "D" }).pushed).toBe(true);
      expect(JSON.parse(only().input)).toMatchObject({ files: [], codexTrustPaths: ["/w"] });
    }
  });

  test("a records machine: each copy, sync or not, renews what is there and says what happened", async () => {
    const host = toRemoteHost(records);
    const login = path.join(there, ".claude", ".credentials.json");
    expect(copyCredentialToRemote(host).said).toBe("the Claude login not there, so not added");
    fs.writeFileSync(login, OLDER);
    expect(copyCredentialToRemote(host)).toEqual({ pushed: true, cred: CRED, said: "renewed the Claude login (1 file)" });
    expect(JSON.parse(fs.readFileSync(login, "utf-8"))).toEqual({ ...JSON.parse(CRED), ...OWN });
    expect((await copyCredentialToRemoteAsync(host)).said).toBe("the Claude login in step");
    fs.writeFileSync(login, OLDER);
    expect((await copyCredentialToRemoteAsync(host)).said).toBe("renewed the Claude login (1 file)");
    fs.writeFileSync(path.join(there, ".codecast", "provider-keys.json"), '{"openai":"old"}');
    expect((await copyProviderKeysToRemoteAsync(host, '{"groq":"no","openai":"new"}')).said).toBe("renewed the provider keys (1 file: openai)");
    expect(copyAgentAuthToRemote(host, bundle).said).toBe("the agent logins in step");
    expect((await copyAgentAuthToRemoteAsync(host, bundle)).said).toBe("the agent logins in step");
    expect(fs.readdirSync(there).sort()).toEqual([".claude", ".codecast"]);
    expect(fs.readdirSync(path.join(there, ".codecast")).sort()).toEqual(["login-renewals.jsonl", "provider-keys.json"]);
  });

  test("an opt-in login pushed before the machine was kept for its records is not renewed there", async () => {
    const token = (access: string) => {
      const f = path.join(process.env.HOME!, ".gemini", "antigravity-cli", "antigravity-oauth-token-unified");
      fs.mkdirSync(path.dirname(f), { recursive: true });
      fs.writeFileSync(f, JSON.stringify({ token: { access_token: access, refresh_token: "made-up" } }));
    };
    const push = (host: RemoteHost) => copyAgentAuthToRemote(host, collectAgentAuthBundle({ home: process.env.HOME!, env: {}, userId: "U", deviceId: "D", logins: host.logins, withClaudeEnv: false }).bundle);
    const arrived = () => fs.readFileSync(path.join(there, ".gemini", "antigravity-cli", "antigravity-oauth-token-unified"), "utf-8");
    const said = (reserved_for?: string) => async () => [{ ...row("i-1", reserved_for), shared_team_ids: [] }];
    writeHosts([entry("i-1", { deviceId: "d-i-1", logins: { off: [], also: ["antigravity"] } })]);
    token("first");
    const [free] = await hostReservations(said());
    const inHand = toRemoteHost(free!.host);
    expect(push(inHand).pushed).toBe(true);
    const before = arrived();
    expect(before).toContain("first");
    token("second");
    push(await withReservation(inHand, said("records, until further notice")));
    expect(arrived()).toBe(before);
    push(toRemoteHost((await hostReservations(said("records, until further notice")))[0]!.host));
    expect(arrived()).toBe(before);
    // Free again, it is renewed.
    push(toRemoteHost((await hostReservations(said()))[0]!.host));
    expect(arrived()).toContain("second");
  });

  test("a machine kept for its records and for CI: no copy reaches it, one label on each of two entries at its address or both on one", async () => {
    const host = { ...records, reservedFor: "records", alsoForCi: "ci: pool" };
    for (const entries of [[host], [{ ...records, reservedFor: "records" }, { ...records, id: "i-9", reservedFor: "ci: pool" }]]) {
      writeHosts(entries);
      const h = toRemoteHost(entries[0]!);
      expect(copiesTo(h)).toMatchObject({ signIns: "none", home: false, why: expect.stringContaining("nothing is sent there") });
      const outcomes = [copyCredentialToRemote(h), await copyCredentialToRemoteAsync(h), await copyProviderKeysToRemoteAsync(h, "{}"), await copyProviderKeysToRemoteAsync(h, null),
        copyAgentAuthToRemote(h, bundle), await copyAgentAuthToRemoteAsync(h, bundle), ensureRemoteCodexTrust(h, "/w", { userId: "U", deviceId: "D" })];
      expect(outcomes.every((o) => o.pushed && !!o.said)).toBe(true);
      await mirrorHomeToHost(h, { force: true });
      expect(calls()).toEqual([]);
    }
  });

  /** What this laptop holds: every login codecast can carry, and a made-up one of a tool it does not know yet. */
  const everyLogin = (n: string) => ({
    ...bundle,
    files: [...new Set([...AGENT_AUTH_SOURCES, ...TOOL_AUTH_SOURCES].map((x) => x.remotePath)), "~/.config/gcloud/credentials.db", "~/.newtool/login"].map((p) => ({ path: p, content: `${p} ${n}`, mode: 0o600 })),
    absent: ["~/.gone/login"],
    envGone: ["OPENAI_API_KEY", "GROQ_API_KEY"],
    claudeEnv: { OPENAI_API_KEY: `openai ${n}`, GROQ_API_KEY: `groq ${n}` },
  });
  const paths = (n: string) => everyLogin(n).files.map((f) => f.path);
  const put = (rel: string, text: string) => { const f = path.join(there, rel); fs.mkdirSync(path.dirname(f), { recursive: true }); fs.writeFileSync(f, text); };
  const on = (rel: string) => fs.readFileSync(path.join(there, rel), "utf-8");
  /** The records machine with every login this laptop once pushed, and codecast's own sign-in. */
  const holding = () => {
    for (const f of everyLogin("old").files) put(f.path.slice(2), f.content);
    put(".gone/login", "still here");
    put(".codecast/config.json", '{"user_id":"U","auth_token":"its own"}');
    put(".codecast/mirrored-claude-env.json", '["GROQ_API_KEY","OPENAI_API_KEY"]');
    put(".claude/settings.json", '{"env":{"OPENAI_API_KEY":"openai old","GROQ_API_KEY":"groq old"}}');
    put(".codecast/agent-auth-origin.json", JSON.stringify({ user_id: "U", device_id: "D", files: Object.fromEntries([...paths("old"), "~/.gone/login"].map((p) => [p, "D"])) }));
  };

  test("a records machine: of every login this laptop holds only Codex's is sent; each other copy there survives, and nothing left out counts as gone", async () => {
    for (const push of [copyAgentAuthToRemote, copyAgentAuthToRemoteAsync]) {
      holding();
      // Set to run through Amazon Bedrock, it still gets no AWS login.
      put(".codex/config.toml", 'model_provider = "amazon-bedrock"\n');
      const res = await push(toRemoteHost(records), everyLogin("new"));
      expect(res).toMatchObject({ pushed: true, files: 2, deleted: 0, env: ["OPENAI_API_KEY"] });
      const sent = only();
      expect(JSON.parse(sent.input).body).toMatchObject({ files: [{ path: "~/.codex/auth.json" }], absent: [], codexTrustPaths: [], claudeEnv: { OPENAI_API_KEY: "openai new" } });
      expect(Object.keys(JSON.parse(sent.input).body).sort()).toEqual(["absent", "claudeEnv", "codexTrustPaths", "files", "origin"]);
      for (const p of paths("new").filter((p) => p !== "~/.codex/auth.json")) {
        expect(sent.input).not.toContain(`${p} new`);
        expect(on(p.slice(2))).toBe(`${p} old`);
      }
      expect(sent.input).not.toContain("groq new");
      expect(on(".codex/auth.json")).toBe("~/.codex/auth.json new");
      expect(on(".gone/login")).toBe("still here");
      expect(JSON.parse(on(".claude/settings.json"))).toEqual({ env: { OPENAI_API_KEY: "openai new", GROQ_API_KEY: "groq old" } });
    }
  });

  test("the Claude login goes to a records machine without the MCP sign-ins this laptop keeps beside it, and those of the machine stay", async () => {
    const here = JSON.stringify({ ...JSON.parse(CRED), mcpOAuth: { linear: { accessToken: "linear-here" }, notion: { accessToken: "notion-here" } } });
    fs.writeFileSync(path.join(process.env.HOME!, ".claude", ".credentials.json"), here);
    const file = path.join(there, ".claude", ".credentials.json");
    for (const push of [copyCredentialToRemote, copyCredentialToRemoteAsync]) {
      fs.writeFileSync(file, OLDER);
      expect(await push(toRemoteHost(records))).toMatchObject({ pushed: true, cred: here });
      expect(JSON.parse(only().input).body).toBe(CRED);
      expect(JSON.parse(fs.readFileSync(file, "utf-8"))).toEqual({ ...JSON.parse(CRED), ...OWN });
    }
  });

  test("a reservation that could not be read counts as a records one; any other machine still gets every login", () => {
    writeHosts([entry("i-1", { reservationReadAt: undefined }), entry("i-4")]);
    const [unread, free] = readHosts().map(toRemoteHost);
    holding();
    copyAgentAuthToRemote(unread!, everyLogin("new"));
    expect(JSON.parse(only().input).body.files.map((f: { path: string }) => f.path)).toEqual(["~/.codex/auth.json"]);
    copyAgentAuthToRemote(free!, everyLogin("new"));
    expect(only().input).toBe(JSON.stringify(everyLogin("new")));
  });

  test("the provider keys sent are Claude's and Codex's; a store that is not JSON is not quoted", async () => {
    put(".codecast/provider-keys.json", '{"anthropic":"a old","openai":"o old","groq":"g old"}');
    await copyProviderKeysToRemoteAsync(toRemoteHost(records), '{"anthropic":"a new","openai":"o new","groq":"g new"}');
    expect(JSON.parse(only().input).body).toBe('{"anthropic":"a new","openai":"o new"}');
    expect(JSON.parse(on(".codecast/provider-keys.json"))).toEqual({ anthropic: "a new", openai: "o new", groq: "g old" });
    const broken = copyProviderKeysToRemoteAsync(toRemoteHost(records), "sk-made-up");
    await expect(broken).rejects.toThrow("the provider key store is not readable JSON");
    expect(calls()).toEqual([]);
  });

  test("codecast's own sign-in on the machine, which cast vault run uses, is in no push and stays byte for byte", async () => {
    holding();
    const before = on(".codecast/config.json");
    const host = toRemoteHost(records);
    copyCredentialToRemote(host);
    await copyProviderKeysToRemoteAsync(host, '{"openai":"k"}');
    copyAgentAuthToRemote(host, everyLogin("new"));
    expect(calls().every((c) => !c.input.includes("config.json") && !c.input.includes("auth_token"))).toBe(true);
    expect(paths("new")).not.toContain("~/.codecast/config.json");
    expect(on(".codecast/config.json")).toBe(before);
  });

  test("no provider keys here, or a trust entry for a moved session: nothing is sent at all", async () => {
    expect((await copyProviderKeysToRemoteAsync(toRemoteHost(records), null)).said).toContain("the ones there stay");
    expect(ensureRemoteCodexTrust(toRemoteHost(records), "/w", { userId: "U", deviceId: "D" })).toMatchObject({ pushed: true });
    expect(calls()).toEqual([]);
  });

  test("a renewal the machine did not take throws, as any failed login push does", async () => {
    fs.writeFileSync(path.join(dir, "bin", "ssh"), "#!/bin/sh\ncat >/dev/null; exit 255\n", { mode: 0o755 });
    expect(() => copyCredentialToRemote(toRemoteHost(records))).toThrow("receiver exited 255");
    await expect(copyCredentialToRemoteAsync(toRemoteHost(records))).rejects.toThrow("receiver exited 255");
    expect(copyAgentAuthToRemote(toRemoteHost(records), bundle).pushed).toBe(false);
  });
});

describe("the counts for the heartbeat", () => {
  /** What was counted since the last look. */
  const counted = () => { const t = takeCopies(false); t?.done(true); return t?.counts; };
  const login = () => path.join(there, ".claude", ".credentials.json");
  const noDial = { deps: { lock: async () => { throw new Error("dialed"); } } as never };

  test("a records machine: a renewal that changed something and each refused copy count once, one in step does not", async () => {
    const host = toRemoteHost(records);
    copyCredentialToRemote(host);
    expect(counted()).toBeUndefined();
    fs.writeFileSync(login(), OLDER);
    copyCredentialToRemote(host);
    expect(counted()).toEqual({ renewed: 1, refused: 0, unread: 0 });
    await copyCredentialToRemoteAsync(host);
    expect(counted()).toBeUndefined();
    await mirrorHomeToHost(host, noDial);
    await copyProviderKeysToRemoteAsync(host, null);
    ensureRemoteCodexTrust(host, "/w", { userId: "U", deviceId: "D" });
    await syncChoice(readHosts()[1], offline);
    expect(counted()).toEqual({ renewed: 0, refused: 4, unread: 0 });
  });

  test("a machine kept for its records and for CI: every copy it does not get counts as refused, none as renewed", async () => {
    const host = toRemoteHost({ ...records, alsoForCi: "ci: pool" });
    copyCredentialToRemote(host);
    await copyProviderKeysToRemoteAsync(host, null);
    copyAgentAuthToRemote(host, bundle);
    expect(calls()).toEqual([]);
    expect(counted()).toEqual({ renewed: 0, refused: 3, unread: 0 });
  });

  test("logins left out on a records machine count as one refused copy per push, Codex's alone as none", async () => {
    const host = toRemoteHost(records);
    copyAgentAuthToRemote(host, { ...bundle, files: [{ path: "~/.codex/auth.json", content: "{}", mode: 0o600 }] });
    await copyProviderKeysToRemoteAsync(host, '{"openai":"k"}');
    expect(counted()).toBeUndefined();
    copyAgentAuthToRemote(host, { ...bundle, files: ["~/.npmrc", "~/.config/gh/hosts.yml"].map((p) => ({ path: p, content: "x", mode: 0o600 })) });
    await copyProviderKeysToRemoteAsync(host, '{"openai":"k","groq":"g"}');
    expect(counted()).toEqual({ renewed: 0, refused: 2, unread: 0 });
  });

  test("a reservation that could not be read has its own number, and its renewals are not counted", async () => {
    writeHosts([entry("i-1", { reservationReadAt: undefined })]);
    const host = toRemoteHost(readHosts()[0]!);
    await mirrorHomeToHost(host, noDial);
    fs.writeFileSync(login(), OLDER);
    expect(copyCredentialToRemote(host).said).toContain("renewed the Claude login");
    expect(counted()).toEqual({ renewed: 0, refused: 0, unread: 1 });
  });

  test("an ordinary machine counts nothing, and a count that cannot be written changes no copy", async () => {
    copyCredentialToRemote(toRemoteHost(ordinary));
    copyAgentAuthToRemote(toRemoteHost(ordinary), bundle);
    expect(counted()).toBeUndefined();
    fs.mkdirSync(path.join(process.env.CODECAST_DIR!, "records-copies"));
    fs.writeFileSync(login(), OLDER);
    expect(copyCredentialToRemote(toRemoteHost(records))).toEqual({ pushed: true, cred: CRED, said: "renewed the Claude login (1 file)" });
    expect(await mirrorHomeToHost(toRemoteHost(records), noDial)).toMatchObject({ skipped: "takes no home" });
  });
});

describe("the home mirror", () => {
  const config = { user_id: "U" } as never;
  const mustNot = (what: string) => async () => { throw new Error(`${what} was called`); };
  const untouched = { readStamp: mustNot("the stamp read"), pullMemory: mustNot("the memory read"), build: mustNot("the build"), push: mustNot("the push"), readLocalStamps: () => { throw new Error("stamps"); }, writeLocalStamps: () => {}, readConfig: () => config } as never;

  test("no path sends a records machine files or reads its memories; a start does not fail on it", async () => {
    const host = toRemoteHost(records);
    expect(await mirrorHomeToHost(host, { force: true, deps: untouched })).toMatchObject({ pushed: false, skipped: "takes no home", reason: expect.stringContaining("kept for its records") });
    const lines: string[] = [];
    const line = await mirrorForPrepare(host, "i-2", (m) => lines.push(m), { config, mirror: (h, o) => mirrorHomeToHost(h, { ...o, deps: untouched }) });
    expect(line).toStartWith("no instruction files or agent settings copied: it is kept for its records");
    expect(lines).toEqual([line]);
    expect(calls()).toEqual([]);
  });

  test("the timer says it once per machine, not every minute", async () => {
    const lines: string[] = [];
    const deps = { ...(untouched as object), listHosts: async () => [toRemoteHost(records)], loggedFailures: new Set<string>(), log: (m: string) => lines.push(m) };
    for (let i = 0; i < 3; i++) expect(await runMirrorTick({ reason: "mirror_changed", onlyIfChanged: i > 0 }, deps)).toEqual({ pushed: [], failed: [], skipped: ["ubuntu@198.51.100.2"] });
    expect(lines).toHaveLength(1);
    expect(lines[0]).toContain("kept for its records");
  });

  test("the timer reads the reservations before each round, and still goes to a CI machine", async () => {
    const asked: string[] = [];
    const hosts = async () => [row("i-1", "records"), row("i-2"), row("i-3", "ci: pool")];
    const listed = await reachableRemoteHosts([], async () => true, (await hostReservations(hosts)).map((r) => r.host));
    expect(listed.map((h) => copiesTo(h).home)).toEqual([false, true, true]);
    // The runner's own list: a server that says i-1 is kept for its records now.
    const server = Bun.serve({ port: 0, fetch: async (req) => { asked.push(new URL(req.url).pathname); return Response.json({ status: "success", value: await hosts(), logLines: [] }); } });
    fs.writeFileSync(path.join(process.env.CODECAST_DIR!, "config.json"), JSON.stringify({ user_id: "U", auth_token: "made-up", convex_url: `http://127.0.0.1:${server.port}` }));
    writeHosts([entry("i-1", { address: undefined })]);
    const run = startStandaloneMirror({ intervalMs: 60_000, log: () => {} });
    try { await run.settled(); } finally { await run.stop(); server.stop(true); }
    expect(asked).toEqual(["/api/query"]);
    expect(readHosts()[0]!.reservedFor).toBe("records");
  });

  test("cast hosts sync refuses a named records machine and previews for the first one that takes a home", async () => {
    const rows = async () => [row("i-1", "records"), row("i-2", "records too"), row("i-3", "ci: pool")];
    expect(await syncChoice(readHosts()[1], rows)).toEqual({ refused: expect.stringContaining("i-2 gets no instruction files or agent settings: it is kept for its records (records too)") });
    expect(await syncChoice(readHosts()[2], rows)).toMatchObject({ preview: { id: "i-3" } });
    expect(await syncChoice(undefined, rows)).toMatchObject({ preview: { id: "i-3" } });
    expect(await syncChoice(undefined, async () => [row("i-1"), row("i-2"), row("i-3")])).toMatchObject({ preview: { id: "i-1" } });
    writeHosts([records]);
    expect(await syncChoice(undefined, offline)).toEqual({ preview: undefined });
    expect(calls()).toEqual([]);
  });
});

describe("the daemon's login rounds", () => {
  const KEYS = '{"openai":"made-up"}';
  const to = (h: CloudHost) => `ubuntu@${h.address}`;
  /** The hosts dialed since the last look. */
  const dialed = () => { const c = calls().flatMap((x) => x.argv.filter((a) => a.startsWith("ubuntu@"))).sort(); fs.rmSync(path.join(dir, "calls"), { recursive: true }); fs.mkdirSync(path.join(dir, "calls")); return c; };
  const noPython = () => fs.writeFileSync(path.join(dir, "bin", "python3"), "#!/bin/sh\necho 'python3: command not found' >&2; exit 127\n", { mode: 0o755 });
  const python = () => fs.rmSync(path.join(dir, "bin", "python3"));
  function rounds(first: Parameters<typeof hostReservations>[0], readKeys?: () => string | null) {
    const state = { rows: first, keys: KEYS as string | null, now: Date.now(), gone: true, lines: [] as string[], revived: 0 };
    const r = new LoginRounds({
      hosts: async () => (await hostReservations(state.rows)).filter((x) => x.host.id !== "i-3").map((x) => toRemoteHost(x.host)),
      readKeys: readKeys ?? (() => state.keys), keysGone: () => state.gone, now: () => state.now, log: (l) => state.lines.push(l), revive: async () => { state.revived++; return 0; },
    });
    return { r, state, tick: async () => { await r.claude("tick", { onlyIfChanged: true }); await r.keys("tick", { onlyIfChanged: true }); } };
  }

  test("a records machine that fails first costs the next machine nothing, is said once, and is not dialed again on the next tick", async () => {
    writeHosts([records, ordinary]);
    noPython();
    const { r, state, tick } = rounds(offline);
    await tick();
    expect(dialed()).toEqual([to(ordinary), to(ordinary), to(records), to(records)]);
    expect(fs.readFileSync(path.join(there, ".claude", ".credentials.json"), "utf-8")).toBe(CRED);
    expect(fs.readFileSync(path.join(there, ".codecast", "provider-keys.json"), "utf-8")).toBe(KEYS);
    expect(state.revived).toBe(1);
    await tick();
    expect(dialed()).toEqual([]);
    // The forced round tries the login again: the same failure is not said again, and once it lands, sessions there are continued.
    await r.claude("periodic");
    expect(dialed()).toEqual([to(ordinary), to(records)]);
    expect(state.lines.filter((l) => l.includes("not renewed"))).toEqual([expect.stringContaining(`Claude login not renewed on ${to(records)}: python3 missing`), expect.stringContaining(`provider keys not renewed on ${to(records)}: python3 missing`)]);
    expect(state.revived).toBe(1);
    python();
    await r.claude("periodic");
    expect(state.revived).toBe(2);
    // The keys wait half an hour, then are tried once.
    dialed();
    await tick();
    expect(dialed()).toEqual([]);
    state.now += 30 * 60_000;
    await tick();
    await tick();
    expect(dialed()).toEqual([to(records)]);
  });

  test("with every machine a failed renewal the login still counts as pushed until the forced round", async () => {
    writeHosts([records]);
    noPython();
    const { state, tick } = rounds(offline);
    await tick();
    expect(dialed()).toHaveLength(2);
    await tick();
    expect(dialed()).toEqual([]);
    expect(state.revived).toBe(0);
  });

  test("an ordinary machine that fails ends its round and is dialed again on every tick, as before", async () => {
    writeHosts([ordinary, entry("i-5")]);
    fs.renameSync(path.join(there, ".codecast"), path.join(there, "x"));
    fs.writeFileSync(path.join(there, ".codecast"), "");
    fs.rmSync(path.join(there, ".claude"), { recursive: true });
    fs.writeFileSync(path.join(there, ".claude"), "");
    const { state, tick } = rounds(offline);
    for (let i = 0; i < 2; i++) { await tick(); expect(dialed()).toEqual([to(ordinary), to(ordinary)]); }
    expect(state.lines.filter((l) => l.includes("push failed (tick)"))).toHaveLength(4);
  });

  test("never read, the server away, then back: the full keys arrive without a key change, and a records machine is not dialed meanwhile", async () => {
    const unread = entry("i-1", { reservationReadAt: undefined });
    writeHosts([unread, records]);
    const store = path.join(there, ".codecast", "provider-keys.json");
    const { r, state } = rounds(offline);
    const tick = () => r.keys("tick", { onlyIfChanged: true });
    await tick();
    expect(dialed()).toEqual([to(unread), to(records)]);
    expect(fs.existsSync(store)).toBe(false);
    await tick();
    expect(dialed()).toEqual([]);
    state.rows = async () => [row("i-1"), row("i-2", "records")];
    await tick();
    expect(dialed()).toEqual([to(unread)]);
    expect(fs.readFileSync(store, "utf-8")).toBe(KEYS);
    expect(state.lines.at(-1)).toBe(`[REMOTE-KEYS] pushed provider keys to ${to(unread)} (tick)`);
    await tick();
    expect(dialed()).toEqual([]);
    // Keys cleared here stay there, undialed, until the label goes; then they go too, without a further step.
    state.keys = null;
    state.rows = async () => [row("i-1", "records"), row("i-2", "records")];
    await tick();
    expect(dialed()).toEqual([]);
    state.rows = async () => [row("i-1"), row("i-2", "records")];
    await tick();
    expect(dialed()).toEqual([to(unread)]);
    expect(fs.existsSync(store)).toBe(false);
  });

  test("a key store that cannot be read dials nobody and clears nothing; read again it is sent, and a missing one still clears", async () => {
    const unread = entry("i-1", { reservationReadAt: undefined });
    writeHosts([unread, records, entry("i-5")]);
    const store = path.join(dir, "home", ".codecast", "provider-keys.json"), theirs = path.join(there, ".codecast", "provider-keys.json");
    const { r, state } = rounds(offline, () => readKeyStore(store));
    const tick = () => r.keys("tick", { onlyIfChanged: true });
    fs.writeFileSync(store, KEYS);
    await tick();
    expect(dialed()).toHaveLength(3);
    // A folder in its place cannot be read, by root either. i-1 is owed the store now, and i-5 has it.
    fs.rmSync(store);
    fs.mkdirSync(store);
    state.rows = async () => [row("i-1"), row("i-2", "records"), row("i-5")];
    for (let i = 0; i < 2; i++) await tick();
    await r.keys("web set");
    expect(dialed()).toEqual([]);
    expect(fs.readFileSync(theirs, "utf-8")).toBe(KEYS);
    expect(state.lines.filter((l) => l.includes("cannot be read"))).toHaveLength(1);
    fs.rmdirSync(store);
    fs.writeFileSync(store, KEYS);
    await tick();
    expect(dialed()).toEqual([to(unread)]);
    // The last key removed in Codecast goes at the next tick; a records machine keeps its own.
    writeProviderKeyStore(path.dirname(store), {});
    state.gone = false;
    await tick();
    expect(dialed()).toEqual([to(unread), to(records), to(entry("i-5"))].sort());
    expect(fs.existsSync(theirs)).toBe(false);
    fs.writeFileSync(theirs, KEYS);
    expect(await copyProviderKeysToRemoteAsync(toRemoteHost(records), "{}\n")).toMatchObject({ pushed: true });
    dialed();
    expect(fs.readFileSync(theirs, "utf-8")).toBe(KEYS);
    fs.writeFileSync(store, KEYS);
    await tick();
    dialed();
    // Half written says nothing about the keys either; missing clears once it is gone for good.
    fs.writeFileSync(store, KEYS.slice(0, 9));
    await tick();
    fs.rmSync(store);
    state.gone = false;
    await tick();
    await r.keys("periodic");
    expect(dialed()).toEqual([]);
    expect(fs.readFileSync(theirs, "utf-8")).toBe(KEYS);
    state.gone = true;
    await tick();
    expect(dialed()).toEqual([to(unread), to(entry("i-5"))].sort());
    expect(fs.existsSync(theirs)).toBe(false);
  });

  test("keys cleared here stay on a machine whose never-touch list holds them, python3 there or not, and go once it is lifted", async () => {
    writeHosts([ordinary]);
    const theirs = path.join(there, ".codecast", "provider-keys.json"), list = path.join(there, ".codecast", "host-trees.json");
    const OWN = '{"groq":"set-there","openai":"made-up"}', to1 = toRemoteHost(ordinary);
    fs.writeFileSync(theirs, OWN);
    const holds = [{ hold: { host: "records are being kept" } }, { hold: { paths: ["~/.codecast"] } }, { hold: { paths: [theirs] } }].map((h) => JSON.stringify(h));
    for (const hold of [...holds, "{ damaged"]) for (const none of [null, "{}\n"]) {
      fs.writeFileSync(list, hold);
      expect((await copyProviderKeysToRemoteAsync(to1, none)).said).toContain("never-touch list");
      expect(fs.readFileSync(theirs, "utf-8")).toBe(OWN);
    }
    noPython();
    expect((await copyProviderKeysToRemoteAsync(to1, null)).said).toContain("never-touch list");
    python();
    dialed();
    const { r, state } = rounds(offline);
    const tick = () => r.keys("tick", { onlyIfChanged: true });
    state.keys = null;
    for (let i = 0; i < 3; i++) await tick();
    expect(dialed()).toEqual([to(ordinary)]);
    expect(state.lines).toEqual([expect.stringContaining("provider keys kept")]);
    expect(fs.readFileSync(theirs, "utf-8")).toBe(OWN);
    // A list that holds something else holds no keys.
    fs.writeFileSync(list, JSON.stringify({ hold: { paths: ["~/work"] } }));
    state.now += 30 * 60_000;
    await tick();
    expect(fs.existsSync(theirs)).toBe(false);
    dialed();
    await tick();
    expect(dialed()).toEqual([]);
  });

  test("a machine asleep while the keys were cleared is cleared once it wakes, and the one cleared before is not dialed again", async () => {
    const [awake, asleep] = [ordinary, entry("i-5")];
    writeHosts([awake, asleep]);
    const theirs = path.join(there, ".codecast", "provider-keys.json");
    let up = [awake, asleep], keys: string | null = KEYS;
    const lines: string[] = [], cleared: string[] = [];
    const r = new LoginRounds({ hosts: async () => up.map(toRemoteHost), readKeys: () => keys, keysGone: () => true, revive: async () => 0, cleared: (h) => cleared.push(h.address), log: (l) => lines.push(l) });
    const tick = () => r.keys("tick", { onlyIfChanged: true });
    await tick();
    dialed();
    expect(cleared).toEqual([]);
    for (const none of [null, "{}\n"]) {
      keys = none;
      up = [awake];
      await tick();
      await tick();
      expect(dialed()).toEqual([to(awake)]);
      fs.writeFileSync(theirs, KEYS); // The two share this home: the sleeping one still has its store.
      up = [awake, asleep];
      await tick();
      expect(dialed()).toEqual([to(asleep)]);
      expect(fs.existsSync(theirs)).toBe(false);
      expect(lines.at(-1)).toBe(`[REMOTE-KEYS] pushed provider keys to ${to(asleep)} (tick, cleared)`);
      await tick();
      expect(dialed()).toEqual([]);
      expect(cleared.splice(0)).toEqual([awake, asleep].map((h) => toRemoteHost(h).address));
      keys = KEYS;
      await tick();
      expect(dialed()).toEqual([to(awake), to(asleep)].sort());
    }
  });

  test("why a machine only gets renewals is said once for all its logins, and again when the reason changes", async () => {
    const unread = entry("i-1", { reservationReadAt: undefined });
    writeHosts([unread, records, entry("i-5")]);
    const { r, state, tick } = rounds(offline);
    const why = () => state.lines.filter((l) => l.includes("only gets renewals"));
    await tick();
    await r.claude("periodic");
    for (const h of readHosts()) r.renewalsOnly(toRemoteHost(h)); // the agent logins' loop
    const [a, b] = [expect.stringMatching(/198\.51\.100\.1 only gets renewals: its reservation could not be read yet/), expect.stringMatching(/198\.51\.100\.2 only gets renewals: it is kept for its records \(records, until/)];
    expect(why()).toEqual([a, b]);
    state.rows = async () => [row("i-1", "records"), row("i-2", "records, until further notice"), row("i-5")];
    await r.claude("periodic");
    expect(why()).toEqual([a, b, expect.stringMatching(/198\.51\.100\.1 only gets renewals: it is kept for its records \(records\)/)]);
  });

  test("the daemon's timers keep a records machine: all three loops take the one host list, which leaves out CI machines alone", async () => {
    const daemon = fs.readFileSync(path.join(import.meta.dir, "..", "daemon.ts"), "utf-8");
    const body = (name: string) => functionBlock(daemon, name).text;
    expect(body("reachableTransferHosts")).toMatch(/\{\s+return reachableCredentialHosts\(listScalewayHosts\(\)\);\s+\}/);
    expect(credentialPushHosts(readHosts()).map((h) => h.id)).toEqual(["i-1", "i-2"]);
    // The Claude login and the provider keys.
    expect(daemon.match(/new LoginRounds\(\{ hosts: (\w+),/)?.[1]).toBe("reachableTransferHosts");
    expect(body("pushCredentialToRemoteHosts")).toContain("loginRounds.claude(reason, opts)");
    expect(body("pushProviderKeysToRemoteHosts")).toContain("loginRounds.keys(reason, opts)");
    // The agent logins: its hosts, grouped, each with the line on why it only gets renewals, then a last look at what goes, then its copy.
    const agents = body("pushAgentAuthToRemoteHosts");
    expect(agents.match(/\w*Hosts\(/g)).toEqual(["pushAgentAuthToRemoteHosts(", "reachableTransferHosts("]);
    expect(agents).toContain("of agentAuthPushGroups(reachable, remoteHome)");
    expect(agents).toContain("const hosts = planAgentAuthPush(members, hash, lastPushedAgentAuthHashByHost, opts);\n");
    expect(agents).toMatch(/for \(const host of hosts\) \{\s+const key = agentAuthHostKey\(host\);\s+loginRounds\.renewalsOnly\(host\);\s+(?:\/\/[^\n]*\s+)?const reserved = await bundleToSend\(host, bundle\);\s+const sent = stillGoing\(reserved, loginWatch\.look\(\)\);\s+const res = await copyAgentAuthToRemoteAsync\(host, sent\);/);
    // No host is skipped before its copy: the one `continue` follows a failed one.
    expect(agents.match(/\bcontinue\b/g)).toHaveLength(1);
    expect(agents.indexOf("continue")).toBeGreaterThan(agents.indexOf("if (!res.pushed)"));
  });

  test("each round reaches a records machine with a renewal", async () => {
    writeHosts([records]);
    for (const [p, was] of [[".claude/.credentials.json", OLDER], [".codecast/provider-keys.json", '{"openai":"old"}']] as const) fs.writeFileSync(path.join(there, p), was);
    const { r, state } = rounds(offline);
    await r.claude("tick", { onlyIfChanged: true });
    expect(JSON.parse(fs.readFileSync(path.join(there, ".claude", ".credentials.json"), "utf-8"))).toEqual({ ...JSON.parse(CRED), ...OWN });
    await r.keys("tick", { onlyIfChanged: true });
    expect(JSON.parse(fs.readFileSync(path.join(there, ".codecast", "provider-keys.json"), "utf-8"))).toEqual(JSON.parse(KEYS));
    expect(state.lines.filter((l) => l.includes(": renewed "))).toHaveLength(2);
    // The agent logins' copy, with the host the daemon's loop would hand it.
    expect(await copyAgentAuthToRemoteAsync(toRemoteHost(records), bundle)).toMatchObject({ pushed: true, said: expect.any(String) });
    expect(dialed()).toEqual([to(records), to(records), to(records)]);
  });
});

describe("a wake or a start", () => {
  async function steps(cloud: CloudHost, more: ReadyHostHomeOptions = {}) {
    const ran: string[] = [];
    fs.writeFileSync(path.join(process.env.CODECAST_DIR!, "config.json"), '{"user_id":"U"}');
    const report = await readyHostHome(toRemoteHost(cloud), {
      cloudId: cloud.id, reservations: offline, localGitRoot: "/Users/a/src/app", diskStep: () => 1e12,
      castStep: () => { ran.push("cast"); return "cast"; },
      hostSetup: () => { ran.push("setup"); return { report: { ok: true, applied: true }, spec: { packages: [], services: [], run: [] } }; },
      loginsDeps: { pushClaude: () => { ran.push("claude"); return { pushed: true }; }, push: () => { ran.push("logins"); return { pushed: true, kept: [] }; }, sources: () => ({ home: path.join(dir, "home"), now: 0, deviceId: "D" }) },
      toolsDeps: { required: () => ({}) as never, run: () => { ran.push("tools"); return { ok: [], installed: [], missing: [], unsupported: [], install: false }; } },
      mirrorDeps: async () => { ran.push("mirror"); return { pushed: true, changed: 0, hash: "h" }; },
      onProgress: (m) => ran.push(`> ${m}`),
      ...more,
    });
    return { ran: ran.filter((r) => !r.startsWith(">")), said: ran.filter((r) => r.startsWith(">")), report, git: calls().length };
  }

  test("a records machine: its sign-ins and one line why, and no other step", async () => {
    const r = await steps(records);
    expect(r.ran).toEqual(["claude", "logins"]);
    expect(r.said[0]).toStartWith("> no codecast update, setup, tools, git or config files: it is kept for its records");
    expect(r.git).toBe(0);
    expect(r.report).toMatchObject({ mirror: "not mirrored", signInsOnly: expect.any(String), logins: { pushed: true } });
    expect(Object.keys(r.report).sort()).toEqual(["logins", "mirror", "signInsOnly"]);
    expect((await steps(records, { skipLogins: true })).ran).toEqual([]);
  });

  test("an ordinary and a ci: machine: every step as before", async () => {
    for (const cloud of [ordinary, ci]) {
      const r = await steps(cloud);
      expect(r.ran).toEqual(["cast", "setup", "claude", "logins", "tools", "mirror"]);
      expect(r.git).toBeGreaterThan(0);
      expect(r.report).not.toHaveProperty("signInsOnly");
      fs.rmSync(path.join(dir, "calls"), { recursive: true });
      fs.mkdirSync(path.join(dir, "calls"));
    }
  });

  test("opened to a team, or turned off, while it is set up: the Antigravity login is not sent, and the rest is", async () => {
    const put = (rel: string, text: string) => { const f = path.join(dir, "home", rel); fs.mkdirSync(path.dirname(f), { recursive: true }); fs.writeFileSync(f, text); };
    put(".gemini/antigravity-cli/antigravity-oauth-token-unified", JSON.stringify({ token: { access_token: "a", refresh_token: "made-up" } }));
    put(".netrc", "machine x login a password b\n");
    const cloud = entry("i-1", { deviceId: "d-i-1", logins: { off: [], also: ["antigravity"] } });
    const antigravity = ["~/.gemini/antigravity-cli/antigravity-oauth-token-unified", "~/.gemini/antigravity-cli/antigravity-oauth-token-unified-session", "~/.gemini/antigravity-unified-session"];
    const start = async (during: (teams: string[]) => void) => {
      writeHosts([cloud]);
      const teams: string[] = [];
      let sent: string[] = [];
      await steps(cloud, {
        reservations: async () => [{ ...row("i-1"), shared_team_ids: [...teams] }],
        hostSetup: () => { during(teams); return { report: { ok: true, applied: true }, spec: { packages: [], services: [], run: [] } }; },
        loginsDeps: { pushClaude: () => ({ pushed: true }), push: (_h, b) => { sent = b.files.map((f) => f.path).sort(); return { pushed: true, kept: [] }; }, sources: () => ({ home: path.join(dir, "home"), env: {}, now: 0, deviceId: "D" }) },
      });
      return sent;
    };
    expect(await start(() => {})).toEqual([...antigravity, "~/.netrc"].sort());
    expect(await start((teams) => { teams.push("team"); })).toEqual(["~/.netrc"]);
    expect(await start(() => { patchHost("i-1", { logins: undefined }); })).toEqual(["~/.netrc"]);
  });

  test("a label set since the last read holds for this very start", async () => {
    expect((await steps(ordinary, { reservations: async () => [row("i-1", "records")] })).ran).toEqual(["claude", "logins"]);
  });
});

test("no other file writes a login or the mirror to a machine past these functions", () => {
  const src = path.join(import.meta.dir, "..");
  const owners: Record<string, string[]> = {
    // Each name is what a new caller would need to push without asking copiesTo.
    "AGENT_AUTH_RECEIVER": ["remote/agentAuthReceiver.py.ts", "remote/renewOnly.py.ts", "remote/session-move.ts"],
    "credentialPushScript": ["remote/credentialPush.ts", "remote/session-move.ts"],
    "replaceFromStdin": ["remote/credentialPush.ts", "remote/session-move.ts"],
    "pushMirrorToHostAsync": ["cloud/mirror/push.ts", "cloud/mirror/runner.ts"],
  };
  const files = fs.readdirSync(src, { recursive: true, encoding: "utf-8" }).filter((f) => f.endsWith(".ts") && !f.endsWith(".test.ts"));
  for (const [name, allowed] of Object.entries(owners)) {
    expect({ name, files: files.filter((f) => new RegExp(`\\b${name}\\b`).test(fs.readFileSync(path.join(src, f), "utf-8"))).sort() }).toEqual({ name, files: allowed });
  }
});
