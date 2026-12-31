import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { settleHome } from "../cloud/env/apply";
import type { EnvPlan } from "../cloud/env/inventory";
import { ParityLedger, parityKey } from "../cloud/env/parity";
import type { ReadyHostHomeReport } from "../cloud/prepare";
import { bundleHash, collectAgentAuthBundle, describeHostLogins, hostLoginSetting, type HostLogins } from "./agentAuth";
import { keptLoginNote } from "./agentAuthOutcome";
import { AGENT_AUTH_RECEIVER } from "./agentAuthReceiver.py";
import { awsProfileChange, awsProfileFiles, awsProfileNames, codecastServerTime, parseAwsSections } from "./awsProfiles";
import { parseAgentAuthReceiverOutput } from "./session-move";

// Made-up values, spelled so a leak is easy to search for.
const CREDS = `[default]
aws_access_key_id = ROOTID
aws_secret_access_key = ROOTSECRET

[wake]
aws_access_key_id = WAKEID
aws_secret_access_key = WAKE/SEC=RET+1
# aws_secret_access_key = OLDWAKESECRET

[push]
aws_access_key_id=PUSHID
aws_secret_access_key=PUSHSECRET

[admin]
aws_access_key_id = ADMINID
aws_secret_access_key = ADMINSECRET
`;
const CONFIG = `[default]
region = us-west-2
output = json

[profile wake]
s3 =
    max_concurrent_requests = 4

[profile push]
region = us-east-2

[profile admin]
region = eu-west-1

[profile role]
role_arn = arn:aws:iam::1:role/x
source_profile = admin

[profile signin]
sso_session = corp

[sso-session corp]
sso_start_url = https://example.test
`;
const files = (...profiles: string[]) => {
  const r = awsProfileFiles(CONFIG, CREDS, profiles);
  if ("refused" in r) throw new Error(r.refused);
  return r;
};
const refusal = (...profiles: string[]) => {
  const r = awsProfileFiles(CONFIG, CREDS, profiles);
  return "refused" in r ? r.refused : "";
};

describe("awsProfileFiles", () => {
  test("one profile arrives under its own name and as default; nothing else does, comments included", () => {
    const f = files("wake");
    expect(awsProfileNames(f.config, f.credentials).sort()).toEqual(["default", "wake"]);
    const creds = parseAwsSections(f.credentials, "credentials");
    for (const name of ["default", "wake"]) {
      expect(creds.get(name)!.get("aws_access_key_id")!.value).toBe("WAKEID");
      expect(creds.get(name)!.get("aws_secret_access_key")!.value).toBe("WAKE/SEC=RET+1");
    }
    expect(f.config + f.credentials).not.toMatch(/ROOT|ADMIN|PUSH|OLDWAKE|sso|eu-west-1/);
  });

  test("the host's default keeps this machine's default region and output when the profile has none; nested settings travel", () => {
    const conf = parseAwsSections(files("wake").config, "config");
    expect(conf.get("default")!.get("region")!.value).toBe("us-west-2");
    expect(conf.get("default")!.get("output")!.value).toBe("json");
    expect(conf.get("wake")!.has("region")).toBe(false);
    expect(conf.get("wake")!.get("s3")!.nested).toEqual(["max_concurrent_requests = 4"]);
    expect(parseAwsSections(files("push").config, "config").get("default")!.get("region")!.value).toBe("us-east-2");
  });

  test("two profiles: the first is default, the second only under its own name", () => {
    const f = files("wake", "push");
    const creds = parseAwsSections(f.credentials, "credentials");
    expect([...creds.keys()]).toEqual(["default", "wake", "push"]);
    expect(creds.get("default")!.get("aws_access_key_id")!.value).toBe("WAKEID");
    expect(creds.get("push")!.get("aws_access_key_id")!.value).toBe("PUSHID");
    expect(parseAwsSections(f.config, "config").get("push")!.get("region")!.value).toBe("us-east-2");
  });

  test("a profile that is missing or needs keys from elsewhere refuses the whole set, naming it", () => {
    expect(refusal("wake", "gone")).toBe("no profile gone on this machine");
    expect(refusal("role")).toContain("source_profile");
    expect(refusal("signin")).toContain("sso_session");
    expect(refusal("wake", "default")).toContain("named first");
    expect(refusal()).toContain("no profile was named");
    expect(awsProfileFiles("[profile bare]\nregion = x\n", null, ["bare"])).toEqual({ refused: "profile bare has no access key of its own" });
    expect(awsProfileFiles(null, null, ["wake"])).toEqual({ refused: "no profile wake on this machine" });
  });

  test("naming default itself writes one section; quoted names and keys kept in config are read", () => {
    expect(awsProfileNames(files("default").config, files("default").credentials)).toEqual(["default"]);
    const r = awsProfileFiles('[profile "a b"] ; note\naws_access_key_id = I\naws_secret_access_key = S\n', "", ["a b"]);
    if ("refused" in r) throw new Error(r.refused);
    expect(r.config).toContain('[profile "a b"]');
    expect(r.config).not.toContain("aws_secret");
    expect(parseAwsSections(r.credentials, "credentials").get("a b")!.get("aws_secret_access_key")!.value).toBe("S");
  });

  test("what a host loses", () => {
    expect(awsProfileChange(["default", "wake", "admin"], ["wake"])).toEqual({ loses: ["admin"], defaultReplaced: true });
    expect(awsProfileChange(["default"], ["default"])).toEqual({ loses: [], defaultReplaced: false });
  });
});

describe("the setting beside --off, --only, --on and --all", () => {
  test("none of them widens aws back to every profile", () => {
    const aws = { profiles: ["wake", "push"], set_at: 5 };
    const cur: HostLogins = { off: ["kube"], aws };
    for (const o of [{ off: "npm" }, { only: "aws,gh" }, { on: "kube" }, { all: true }]) expect(hostLoginSetting(cur, o)!.aws).toEqual(aws);
    expect(describeHostLogins(cur)).toBe("all but kube; aws: only profiles wake (also as default), push");
    expect(describeHostLogins({ off: ["aws"], aws })).toBe("all but aws");
    expect(describeHostLogins({ off: [], aws: { profiles: null, set_at: 6 } })).toBe("all");
  });
});

describe("codecastServerTime", () => {
  const at = Date.parse("2026-12-22T19:39:20Z");
  const answer = (headers: Record<string, string>) => (async () => new Response("", { headers })) as unknown as typeof fetch;
  test("reads the server's Date header, whatever this machine's clock says; refuses without one", async () => {
    expect(await codecastServerTime("https://x.test/", answer({ date: "Tue, 22 Dec 2026 19:39:20 GMT" }))).toBe(at);
    expect(codecastServerTime("https://x.test", answer({}))).rejects.toThrow("nothing changed");
    expect(codecastServerTime("https://x.test", (async () => { throw new Error("offline"); }) as unknown as typeof fetch)).rejects.toThrow("offline");
  });
});

// Two laptops push to one host with the real bundle and the real receiver.
const python3 = spawnSync("python3", ["--version"]).status === 0;
(python3 ? describe : describe.skip)("two machines and one host", () => {
  let dir: string, host: string;
  beforeEach(() => {
    dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "aws-profiles-")));
    host = path.join(dir, "host");
    fs.mkdirSync(path.join(host, ".codecast"), { recursive: true });
    for (const m of ["A", "B"]) laptop(m, CONFIG, CREDS);
  });
  afterEach(() => fs.rmSync(dir, { recursive: true, force: true }));

  function laptop(m: string, config: string, creds: string): void {
    fs.mkdirSync(path.join(dir, m, ".aws"), { recursive: true });
    fs.writeFileSync(path.join(dir, m, ".aws", "config"), config);
    fs.writeFileSync(path.join(dir, m, ".aws", "credentials"), creds);
  }
  const collect = (m: string, logins?: HostLogins, now = Date.now()) =>
    collectAgentAuthBundle({ home: path.join(dir, m), env: {}, now, userId: "U", deviceId: m, hostHome: "/home/ubuntu", logins });
  function push(m: string, logins?: HostLogins, o: { now?: number; receiver?: string } = {}) {
    const r = spawnSync("python3", ["-c", o.receiver ?? AGENT_AUTH_RECEIVER], {
      input: JSON.stringify(collect(m, logins, o.now).bundle), encoding: "utf-8", timeout: 30_000,
      env: { ...process.env, HOME: host, CAST_MIRROR_LOCK_WAIT: "2" },
    });
    return parseAgentAuthReceiverOutput(r.stdout ?? "", r.status, r.stderr ?? "");
  }
  const read = (rel: string) => fs.readFileSync(path.join(host, rel), "utf-8");
  const names = () => awsProfileNames(read(".aws/config"), read(".aws/credentials")).sort();
  const whole = () => read(".aws/credentials") === CREDS && read(".aws/config") === CONFIG;
  const set = (at: number, ...profiles: string[]): HostLogins => ({ off: [], aws: { profiles, set_at: at } });
  const undone = (at: number): HostLogins => ({ off: [], aws: { profiles: null, set_at: at } });
  const PAIR = ["~/.aws/credentials host-profile", "~/.aws/config host-profile"].sort();

  /** What `cast cloud`'s carry report says of the two files after this push. */
  function report(receiver: ReturnType<typeof push>): Record<string, string> {
    const ledger = new ParityLedger();
    const loginPaths = { "~/.aws/config": "aws-config", "~/.aws/credentials": "aws-credentials" };
    for (const id of Object.values(loginPaths)) ledger.plan("login", id);
    settleHome(ledger, { loginPaths } as unknown as EnvPlan, { logins: { pushed: receiver.pushed, skipped: [], envSkipped: [], kept: receiver.kept, claude: { pushed: true }, shipped: "aws", receiver } } as unknown as ReadyHostHomeReport, "i-1");
    return Object.fromEntries(Object.values(loginPaths).map((id) => [id, ledger.get(parityKey("login", id))!.status]));
  }

  test("the carry report says carried only when the files landed", () => {
    expect(report(push("A", set(10, "wake")))).toEqual({ "aws-config": "carried", "aws-credentials": "carried" });
    expect(report(push("B"))).toEqual({ "aws-config": "present", "aws-credentials": "present" });
    fs.writeFileSync(path.join(host, ".codecast", "agent-auth-origin.json"), JSON.stringify({ user_id: "U", files: { "~/.aws/credentials": "A" } }));
    expect(report(push("A", set(20, "push")))).toEqual({ "aws-config": "present", "aws-credentials": "failed" });
    expect(names()).toEqual(["default", "wake"]);
  });

  test("no setting: the bundle and the host are what they were before the setting existed", () => {
    const { bundle } = collect("A");
    expect("awsPin" in bundle).toBe(false);
    expect(bundle.files.filter((f) => f.path.startsWith("~/.aws/")).map((f) => f.content)).toEqual([CONFIG, CREDS]);
    expect(bundleHash(bundle)).toBe(bundleHash(collect("A", { off: [] }).bundle));
    push("A");
    expect(whole()).toBe(true);
    expect(fs.existsSync(path.join(host, ".codecast", "aws-profiles.json"))).toBe(false);
    // The other laptop's push is refused by ownership, as before.
    expect(push("B").kept.sort()).toEqual(["~/.aws/config other-mac", "~/.aws/credentials other-mac"]);
    expect(whole()).toBe(true);
  });

  test("a setting: only those profiles arrive, over a copy the other laptop pushed, which cannot put it back", () => {
    push("B");
    expect(whole()).toBe(true);
    expect(push("A", set(10, "wake", "push"))).toMatchObject({ pushed: true, files: 2, kept: [] });
    expect(names()).toEqual(["default", "push", "wake"]);
    expect(read(".aws/config") + read(".aws/credentials")).not.toMatch(/ROOT|ADMIN|OLDWAKE/);
    expect(fs.statSync(path.join(host, ".aws/credentials")).mode & 0o777).toBe(0o600);
    const kept = push("B").kept.sort();
    expect(kept).toEqual(PAIR);
    expect(keptLoginNote(kept[0]!)).toContain("newer change on another machine");
    expect(names()).toEqual(["default", "push", "wake"]);
    // B logs out of aws altogether: the host's copy is not B's to delete.
    fs.rmSync(path.join(dir, "B", ".aws"), { recursive: true });
    push("B");
    expect(names()).toEqual(["default", "push", "wake"]);
  });

  test("a named profile gone from the laptop: nothing of aws is sent, the reason names it, and the host keeps its copy", () => {
    push("A", set(10, "wake", "push"));
    const before = read(".aws/credentials");
    laptop("A", CONFIG.replace(/\[profile push\][^[]*/, ""), CREDS.replace(/\[push\][^[]*/, ""));
    const { bundle, skipped } = collect("A", set(10, "wake", "push"));
    expect(bundle.files.some((f) => f.path.startsWith("~/.aws/"))).toBe(false);
    expect(bundle.absent.some((p) => p.startsWith("~/.aws/"))).toBe(false);
    expect("awsPin" in bundle).toBe(false);
    expect(skipped.filter((s) => s.id.startsWith("aws")).map((s) => s.reason)).toEqual(Array(2).fill("no profile push on this machine"));
    push("A", set(10, "wake", "push"));
    expect(read(".aws/credentials")).toBe(before);
  });

  test("two laptops with different settings: the newer one stays, in either push order", () => {
    push("A", set(10, "wake"));
    push("B", set(20, "push"));
    expect(names()).toEqual(["default", "push"]);
    expect(push("A", set(10, "wake")).kept.sort()).toEqual(PAIR);
    expect(names()).toEqual(["default", "push"]);
    // The same instant with another set: what the host has stays, so the two never take turns.
    expect(push("A", set(20, "wake")).kept.sort()).toEqual(PAIR);
    push("A", set(30, "wake"));
    expect(names()).toEqual(["default", "wake"]);
  });

  test("a laptop whose clock is a day behind or ahead changes nothing: only the setting's server time orders it", () => {
    const day = 86_400_000;
    push("A", set(10, "wake"), { now: Date.now() + day });
    push("B", set(20, "push"), { now: Date.now() - day });
    expect(names()).toEqual(["default", "push"]);
    push("A", set(10, "wake"), { now: Date.now() + day });
    expect(names()).toEqual(["default", "push"]);
  });

  test("undone on one laptop while the other is offline: the whole folder is back, and the other's old setting stays out", () => {
    push("A", set(10, "wake"));
    expect(push("B", undone(20))).toMatchObject({ files: 2, kept: [] });
    expect(whole()).toBe(true);
    // A comes back, never having heard of the undo.
    expect(push("A", set(10, "wake")).kept.sort()).toEqual(PAIR);
    expect(whole()).toBe(true);
    // And a new setting on A after that holds again.
    push("A", set(30, "push"));
    expect(names()).toEqual(["default", "push"]);
  });

  test("files no laptop pushed are the host's own: neither is replaced and the setting is not recorded", () => {
    fs.mkdirSync(path.join(host, ".aws"));
    fs.writeFileSync(path.join(host, ".aws", "config"), "[default]\nregion = mine\n");
    expect(push("A", set(10, "wake")).kept).toEqual(["~/.aws/config host-owned", "~/.aws/credentials pair-kept"]);
    expect(read(".aws/config")).toBe("[default]\nregion = mine\n");
    expect(fs.existsSync(path.join(host, ".aws", "credentials"))).toBe(false);
    expect(fs.existsSync(path.join(host, ".codecast", "aws-profiles.json"))).toBe(false);
  });

  test("a push that fails, at any file, before or while moving them, leaves the old folder whole and usable", () => {
    push("B");
    for (const call of ["os.fsync(f.fileno())", "os.replace(tmp, dest)"]) for (const n of [1, 2, 3]) {
      // Fail the nth staged write or move of the aws set, once.
      const at = AGENT_AUTH_RECEIVER.indexOf("def write_aws");
      const inWrite = call.startsWith("os.fsync");
      const guard = `boom(); ${call}`;
      const [head, tail] = [AGENT_AUTH_RECEIVER.slice(0, at), AGENT_AUTH_RECEIVER.slice(at)];
      const body = inWrite ? head.replace(call, guard) + tail : head + tail.replace(call, guard);
      // The aws set is written first, so the first three of either call are its record and two files.
      const broken = `hits = [0]\ndef boom():\n    hits[0] += 1\n    if hits[0] == ${n}:\n        raise OSError(28, "No space left on device")\n${body}`;
      const r = push("A", set(10, "wake"), { receiver: broken });
      for (const f of ["~/.aws/config", "~/.aws/credentials"]) expect(r.errors!.some((e) => e.startsWith(`${f}:`) && e.includes("No space left"))).toBe(true);
      expect(report(r)).toEqual({ "aws-config": "failed", "aws-credentials": "failed" });
      expect(whole()).toBe(true);
      expect(fs.existsSync(path.join(host, ".codecast", "aws-profiles.json"))).toBe(false);
      for (const d of [".aws", ".codecast"]) expect(fs.readdirSync(path.join(host, d)).filter((f) => f.startsWith(".cast-auth"))).toEqual([]);
    }
    push("A", set(10, "wake"));
    expect(names()).toEqual(["default", "wake"]);
  });

  test("an unreadable record on the host still holds against a laptop with no setting; one with a setting repairs it", () => {
    push("A", set(10, "wake"));
    fs.writeFileSync(path.join(host, ".codecast", "aws-profiles.json"), "{");
    expect(push("A").kept.sort()).toEqual(PAIR);
    push("A", set(10, "wake"));
    expect(JSON.parse(read(".codecast/aws-profiles.json"))).toEqual({ profiles: ["wake"], set_at: 10 });
  });
});
