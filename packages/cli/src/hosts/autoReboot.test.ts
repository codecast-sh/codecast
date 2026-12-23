import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { execFile } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { promisify } from "node:util";
import { describeAsker } from "./autoReboot.js";

// ensureUp against a hung host, whole: a fake `aws` that keeps the instance's
// tags in a file, a fake `ssh` that answers only once the host was rebooted, a
// codecast server that lists the devices, and a clock that skips the waits.

const HOST = { id: "i-0abc", provider: "aws", region: "us-west-2", platform: "linux", user: "ubuntu", keyPath: "/k", deviceId: "dev-1" };
const device = (over: object = {}) => ({ device_id: "dev-1", label: "Worker", cloud_host: { managed_by: "m", instance_id: "i-0abc", provider: "aws" }, ...over });
const ago = (minutes: number) => new Date(Date.now() - minutes * 60_000).toISOString();

let dir: string;
beforeAll(() => { dir = fs.mkdtempSync(path.join(os.tmpdir(), "auto-reboot-")); });
afterAll(() => fs.rmSync(dir, { recursive: true, force: true }));

interface Case { devices?: object[] | "down"; tag?: string; tagWrite?: "refused" | "lost" }
let n = 0;
async function wake({ devices = [device()], tag, tagWrite }: Case): Promise<{ calls: string[]; reboots: number; tag: string; error?: string }> {
  const home = path.join(dir, String(n++));
  const bin = path.join(home, ".local", "bin");
  fs.mkdirSync(bin, { recursive: true });
  const f = (name: string) => path.join(home, name);
  fs.writeFileSync(f("calls"), "");
  fs.writeFileSync(f("tags"), JSON.stringify(tag ? [{ Key: "codecast:auto-reboot", Value: tag }] : []));
  const write = tagWrite === "refused" ? `echo "An error occurred (UnauthorizedOperation)" >&2; exit 254`
    : tagWrite === "lost" ? `echo '[{"Key":"codecast:auto-reboot","Value":"${new Date().toISOString()} machine other"}]' > "${f("tags")}"; echo '{}'`
      : `for a in "$@"; do case "$a" in "[{"*) echo "$a" > "${f("tags")}";; esac; done; echo '{}'`;
  fs.writeFileSync(path.join(bin, "aws"), `#!/bin/sh
echo "$*" >> "${f("calls")}"
case "$*" in
  *describe-instances*) echo "{\\"Reservations\\":[{\\"Instances\\":[{\\"State\\":{\\"Name\\":\\"running\\"},\\"PublicIpAddress\\":\\"203.0.113.9\\",\\"Tags\\":$(cat "${f("tags")}")}]}]}";;
  *describe-instance-status*) echo '{"InstanceStatuses":[{"InstanceStatus":{"Status":"impaired"}}]}';;
  *create-tags*) ${write};;
  *reboot-instances*) touch "${f("rebooted")}"; echo '{}';;
  *) echo '{}';;
esac
`, { mode: 0o755 });
  fs.writeFileSync(path.join(bin, "ssh"), `#!/bin/sh\n[ -f "${f("rebooted")}" ] && exit 0\nexit 255\n`, { mode: 0o755 });
  const { stdout } = await promisify(execFile)(process.execPath, ["-e", `
    import { mock } from "bun:test";
    const devices = ${JSON.stringify(devices)};
    mock.module(${JSON.stringify(path.resolve(import.meta.dir, "../remote/convexClient.ts"))}, () => ({
      convexClient: async () => ({ token: "t", api: { devices: { listDevices: "listDevices" } }, client: { query: async () => { if (devices === "down") throw new Error("server unreachable"); return devices; } } }),
    }));
    const { ensureUp } = await import(${JSON.stringify(path.resolve(import.meta.dir, "../browser/cloudHost.ts"))});
    const real = Date.now; const late = globalThis.setTimeout;
    let skipped = 0;
    Date.now = () => real() + skipped;
    globalThis.setTimeout = (fn, ms, ...a) => { skipped += ms ?? 0; return late(fn, 0, ...a); };
    let error;
    try { await ensureUp(${JSON.stringify(HOST)}); } catch (e) { error = e.message; }
    console.log(JSON.stringify({ error }));
    process.exit(0);
  `], { env: { ...process.env, HOME: home, PATH: `${bin}:${process.env.PATH}`, CODECAST_CONVERSATION_ID: "jx-asker" }, timeout: 30_000 });
  const calls = fs.readFileSync(f("calls"), "utf-8").trim().split("\n");
  return { calls, reboots: calls.filter((c) => c.includes("reboot-instances")).length, tag: fs.readFileSync(f("tags"), "utf-8"), ...JSON.parse(stdout.trim().split("\n").pop()!) };
}

describe("ensureUp on a running host whose OS stopped answering", () => {
  test("reboots an unreserved one, after recording which machine, session and command asked", async () => {
    const r = await wake({});
    expect(r.error).toBeUndefined();
    expect(r.reboots).toBe(1);
    const at = (what: string) => r.calls.findIndex((c) => c.includes(what));
    expect(at("create-tags")).toBeGreaterThan(-1);
    expect(at("create-tags")).toBeLessThan(at("reboot-instances"));
    expect(r.tag).toContain(`machine ${os.hostname()}`);
    expect(r.tag).toContain("session jx-asker");
    expect(r.tag).toContain("command cast ");
  }, 40_000);

  test("reboots again once the last automatic reboot is over 15 minutes old", async () => {
    expect((await wake({ tag: `${ago(16)} machine other` })).reboots).toBe(1);
  }, 40_000);

  test.each<[string, Case, string]>([
    ["reserved for a job", { devices: [device({ reserved_for: "Union overnight checks" })] }, 'reserved for "Union overnight checks". A person or the job\'s owner must reboot it'],
    ["whose reservation cannot be read", { devices: "down" }, "could not read whether it is reserved (server unreachable)"],
    ["the server lists no device for", { devices: [] }, "lists no device for it"],
    ["another machine rebooted 10 minutes ago", { tag: `${ago(10)} machine other` }, "codecast already rebooted it at"],
    ["another machine is claiming at the same moment", { tagWrite: "lost" }, "another machine is rebooting it"],
    ["whose reboot cannot be recorded", { tagWrite: "refused" }, "could not be recorded"],
  ])("leaves alone one %s, and says so", async (_name, c, why) => {
    const r = await wake(c);
    expect(r.reboots).toBe(0);
    expect(r.error).toContain("i-0abc is running but never accepted SSH at 203.0.113.9; its OS is not responding and codecast did not reboot it");
    expect(r.error).toContain(why);
  }, 40_000);
});

describe("describeAsker", () => {
  test("names the verbs and never what a person typed after them", () => {
    expect(describeAsker({ CODECAST_SESSION_ID: "s1" }, ["hosts", "wake", "i-0abc"], "mac 1234")).toBe("machine mac 1234 / session s1 / command cast hosts wake");
    expect(describeAsker({}, ["spawn", "--cloud", "--", "the secret plan"], "mac 1234")).toBe("machine mac 1234 / session none / command cast spawn");
    expect(describeAsker({}, ["spawn", "Fix the secret plan"], "Ashot's Mac")).toBe("machine Ashot_s Mac / session none / command cast spawn");
  });
});
