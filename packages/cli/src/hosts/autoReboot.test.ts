import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { execFile } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { promisify } from "node:util";

// ensureUp against a hung host, whole: a fake `aws` that logs its calls, a
// fake `ssh` that answers only once the host was rebooted, a codecast server
// that lists the devices, and a clock that skips the waits.

const HOST = { id: "i-0abc", provider: "aws", region: "us-west-2", platform: "linux", user: "ubuntu", keyPath: "/k", deviceId: "dev-1" };
const device = (over: object = {}) => ({ device_id: "dev-1", label: "Worker", cloud_host: { managed_by: "m", instance_id: "i-0abc", provider: "aws" }, ...over });

let dir: string;
beforeAll(() => { dir = fs.mkdtempSync(path.join(os.tmpdir(), "auto-reboot-")); });
afterAll(() => fs.rmSync(dir, { recursive: true, force: true }));

let n = 0;
async function wake(devices: object[] | "down" = [device()]): Promise<{ reboots: number; error?: string }> {
  const home = path.join(dir, String(n++));
  const bin = path.join(home, ".local", "bin");
  fs.mkdirSync(bin, { recursive: true });
  const f = (name: string) => path.join(home, name);
  fs.writeFileSync(f("calls"), "");
  fs.writeFileSync(path.join(bin, "aws"), `#!/bin/sh
echo "$*" >> "${f("calls")}"
case "$*" in
  *describe-instances*) echo "{\\"Reservations\\":[{\\"Instances\\":[{\\"State\\":{\\"Name\\":\\"running\\"},\\"PublicIpAddress\\":\\"203.0.113.9\\"}]}]}";;
  *describe-instance-status*) echo '{"InstanceStatuses":[{"InstanceStatus":{"Status":"impaired"}}]}';;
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
  `], { env: { ...process.env, HOME: home, PATH: `${bin}:${process.env.PATH}` }, timeout: 30_000 });
  const calls = fs.readFileSync(f("calls"), "utf-8").trim().split("\n");
  return { reboots: calls.filter((c) => c.includes("reboot-instances")).length, ...JSON.parse(stdout.trim().split("\n").pop()!) };
}

describe("ensureUp on a running host whose OS stopped answering", () => {
  test("reboots an unreserved one, once", async () => {
    const r = await wake();
    expect(r.error).toBeUndefined();
    expect(r.reboots).toBe(1);
  }, 40_000);

  test.each<[string, object[] | "down", string]>([
    ["reserved for a job", [device({ reserved_for: "Union overnight checks" })], 'reserved for "Union overnight checks". A person or the job\'s owner must reboot it'],
    ["reserved on its current device row, with an old unreserved one listed first", [device({ device_id: "dev-old" }), device({ reserved_for: "Union overnight checks" })], 'reserved for "Union overnight checks"'],
    ["whose reservation cannot be read", "down", "could not read whether it is reserved (server unreachable)"],
    ["the server lists no device for", [], "lists no device for it"],
  ])("leaves alone one %s, and says so", async (_name, devices, why) => {
    const r = await wake(devices);
    expect(r.reboots).toBe(0);
    expect(r.error).toContain("i-0abc is running but never accepted SSH at 203.0.113.9; its OS is not responding and codecast did not reboot it");
    expect(r.error).toContain(why);
  }, 40_000);
});
