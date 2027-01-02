// Two laptops of one person and the Codex login on a machine both push to. All logins are invented.
import { afterEach, beforeEach, describe, expect, setDefaultTimeout, test } from "bun:test";
import { spawnSync } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { deviceNames } from "../browser/cloudHost";
import { pushAgentLoginsNow } from "../cloud/prepare";
import { jwt } from "../test-helpers/codexCloudFixtures";
import { AGENT_AUTH_RECEIVER } from "./agentAuthReceiver.py";
import { RENEW_RECEIVER } from "./renewOnly.py";
import { parseAgentAuthReceiverOutput, type RemoteHost } from "./session-move";

// Each push starts python: on a busy machine a test of several takes longer than the default 5 s.
setDefaultTimeout(30_000);

const CODEX = "~/.codex/auth.json", ACCOUNT = "acct-secret", PERSON = "person-secret";
const day = (n: number) => `2026-12-${String(n).padStart(2, "0")}T00:00:00Z`;
let home: string, said: string;

/** A login of `day`; `grant` tells two apart that have the same date. */
const login = (at: unknown, o: { account?: unknown; sub?: unknown; grant?: string } = {}) => JSON.stringify({
  tokens: { access_token: "made-up", refresh_token: o.grant ?? "g", account_id: "account" in o ? o.account : ACCOUNT, id_token: jwt({ sub: "sub" in o ? o.sub : PERSON, email: "person@example.com" }) },
  ...(at === undefined ? {} : { last_refresh: at }),
});
const auth = () => path.join(home, ".codex/auth.json");
const there = () => fs.readFileSync(auth(), "utf-8");
const stamp = () => path.join(home, ".codecast/agent-auth-origin.json");
const owner = () => JSON.parse(fs.readFileSync(stamp(), "utf-8")).files[CODEX];

function run(device: string, bundle: Record<string, unknown>, script = AGENT_AUTH_RECEIVER) {
  const full = { origin: { user_id: "U", device_id: device, pushed_at: "t" }, files: [], absent: [], codexTrustPaths: [], ...bundle };
  const r = spawnSync("python3", ["-c", script], { input: JSON.stringify(script === RENEW_RECEIVER ? { kind: "agents", body: full } : full), encoding: "utf-8", env: { ...process.env, HOME: home, PYTHONDONTWRITEBYTECODE: "1", CAST_MIRROR_LOCK_WAIT: "2" }, timeout: 30_000 });
  said += r.stdout + r.stderr;
  return parseAgentAuthReceiverOutput(r.stdout, r.status, r.stderr);
}
/** A push of the login. The date the laptop sends beside it is a lie, so a rule that trusted it would show. */
const push = (device: string, content: string, script?: string) => run(device, { files: [{ path: CODEX, content, mode: 0o600, last_refresh: Date.parse(day(28)) }] }, script);

beforeEach(() => {
  said = "";
  home = fs.mkdtempSync(path.join(os.tmpdir(), "newer-codex-"));
  fs.mkdirSync(path.join(home, ".codecast"));
  fs.writeFileSync(path.join(home, ".codecast/config.json"), '{"user_id":"U"}');
  push("A", login(day(10)));
  expect(owner()).toBe("A");
});
afterEach(() => {
  // Not whole, not in part, not hashed: nothing the receiver prints is about the account.
  for (const word of [ACCOUNT, PERSON, "person@", "acct"]) expect(said).not.toContain(word);
  expect(said).not.toMatch(/[0-9a-f]{16}/i);
  fs.rmSync(home, { recursive: true, force: true });
});

/** Laptop B's push changes nothing and names A as the one on record. */
function refused(content: string) {
  const before = there();
  expect(push("B", content)).toMatchObject({ files: 0, kept: [`${CODEX} other-mac`], onRecord: { [CODEX]: "A" } });
  expect(there()).toBe(before);
  expect(owner()).toBe("A");
}

describe("the other laptop's login", () => {
  test("the same account's newer one is taken, and that laptop is on record from then on", () => {
    expect(push("B", login(day(11)))).toMatchObject({ files: 1, kept: [] });
    expect([there(), owner()]).toEqual([login(day(11)), "B"]);
    // A, back with its older one, is refused; its next renewal wins again.
    expect(push("A", login(day(10)))).toMatchObject({ files: 0, kept: [`${CODEX} other-mac`], onRecord: { [CODEX]: "B" } });
    expect(push("A", login(day(12))).files).toBe(1);
    expect(owner()).toBe("A");
  });

  test("an older one and one of the same date stay out", () => {
    refused(login(day(9)));
    refused(login(day(10), { grant: "other" }));
  });

  test.each<[string, Parameters<typeof login>[1]]>([
    ["another account", { account: "acct-other" }], ["another person in the same account", { sub: "person-other" }],
    ["no account", { account: undefined }], ["no person", { sub: undefined }], ["an account that is no text", { account: 5 }],
  ])("%s, however new: it stays out", (_name, who) => refused(login(day(20), who)));

  test("no account or no person on the machine's side either: two unknowns are not the same", () => {
    for (const who of [{ account: undefined }, { sub: undefined }]) {
      push("A", login(day(10), who));
      refused(login(day(20), who));
      refused(login(day(20)));
    }
  });

  test("a login without a date, on either side, and one that is no login", () => {
    for (const at of [undefined, "soon", 5]) refused(login(at));
    refused("{ broken");
    push("A", login(undefined));
    refused(login(day(20)));
  });

  test("a date more than an hour ahead of the machine's clock does not win; one within the hour does", () => {
    refused(login(new Date(Date.now() + 2 * 3600_000).toISOString()));
    expect(push("B", login(new Date(Date.now() + 1800_000).toISOString())).files).toBe(1);
  });

  test("a login made on the machine, and a record of another user or of none", () => {
    for (const record of [{ user_id: "U", device_id: "A", files: {} }, { user_id: "V", device_id: "A", files: { [CODEX]: "A" } }, { device_id: "A", files: { [CODEX]: "A" } }]) {
      fs.writeFileSync(auth(), login(day(10)));
      fs.writeFileSync(stamp(), JSON.stringify(record));
      // Twice: the record the first push writes names this user, and must not carry the other entry over.
      for (let i = 0; i < 2; i++) expect(push("B", login(day(20)))).toMatchObject({ files: 0, kept: [`${CODEX} host-owned`] });
      expect(there()).toBe(login(day(10)));
    }
  });

  test("three laptops in turn: each newer one is taken, and equal dates do not swing the record", () => {
    for (const [i, d] of ["B", "C", "A"].entries()) expect(push(d, login(day(11 + i), { grant: d })).files).toBe(1);
    for (const d of ["B", "C", "B", "C"]) expect(push(d, login(day(13), { grant: d })).files).toBe(0);
    expect([owner(), JSON.parse(there()).tokens.refresh_token]).toEqual(["A", "A"]);
  });

  test("no other login is taken over, dated or not", () => {
    const grok = "~/.grok/auth.json";
    run("A", { files: [{ path: grok, content: login(day(10)), mode: 0o600 }] });
    expect(run("B", { files: [{ path: grok, content: login(day(20)), mode: 0o600 }] })).toMatchObject({ files: 0, kept: [`${grok} other-mac`] });
  });
});

describe("machines that are held", () => {
  test("the never-touch list: the newer login of the same account is a renewal, and nothing is deleted", () => {
    fs.writeFileSync(path.join(home, ".codecast/host-trees.json"), '{"hold":{"host":"kept"}}');
    fs.mkdirSync(path.join(home, ".codecast/codex-accounts"));
    expect(push("B", login(day(11)))).toMatchObject({ files: 1, deleted: 0 });
    expect(fs.existsSync(path.join(home, ".codecast/codex-accounts"))).toBe(true);
    expect(run("B", { absent: [CODEX] }).deleted).toBe(0);
    expect(there()).toBe(login(day(11)));
  });

  test("a records machine takes only the laptop on record's renewals", () => {
    expect(push("B", login(day(11)), RENEW_RECEIVER)).toMatchObject({ files: 0, kept: [`${CODEX} host-owned`] });
    expect(push("A", login(day(12)), RENEW_RECEIVER).files).toBe(1);
  });
});

test("a sign-out: on the laptop that lost the record nothing goes; on the one that has it the login goes, and the other's next push puts its own back", () => {
  push("B", login(day(11)));
  expect(run("A", { absent: [CODEX] }).deleted).toBe(0);
  expect(there()).toBe(login(day(11)));
  expect(run("B", { absent: [CODEX] }).deleted).toBe(1);
  expect(push("A", login(day(10)))).toMatchObject({ files: 1, kept: [] });
  expect([there(), owner()]).toEqual([login(day(10)), "A"]);
});

test("the laptop on record is named by its name, never by its id", async () => {
  const names = await deviceNames(async () => [{ device_id: "device-id-A", label: "macOS - Studio.local", platform: "darwin" }]);
  const lines: string[] = [];
  const report = (id: string) => pushAgentLoginsNow({ address: "198.51.100.1", user: "ubuntu" } as RemoteHost, {
    onProgress: (l) => lines.push(l), config: { user_id: "U" } as any, deviceNames: names,
    deps: { pushClaude: () => ({ pushed: true }), sources: () => ({ home, now: Date.now(), deviceId: "B", env: {} }), push: () => ({ pushed: true, kept: [`${CODEX} other-mac`], onRecord: { [CODEX]: id } }) },
  });
  expect((await report("device-id-A")).macs).toEqual({ [CODEX]: "Studio" });
  expect(lines.some((l) => l.startsWith(`${CODEX} kept: Studio put it there`))).toBe(true);
  const unknown = await report("device-id-C");
  expect(unknown.macs).toBeUndefined();
  expect(lines.at(-2) + lines.at(-1)!).toContain("another Mac of yours");
  expect(JSON.stringify([unknown, await report("device-id-A"), lines])).not.toContain("device-id");
  expect(await deviceNames(async () => { throw new Error("offline"); })).toEqual(new Map());
});
