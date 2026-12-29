import { afterEach, beforeEach, expect, test } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { writeHosts, type CloudHost } from "../browser/cloudHost";
import type { RemoteHost } from "../remote/session-move";
import { recordsRefusal, updatesOffRefusal } from "./updateGuard";
import { CAST_UNREADABLE } from "./updateHost";

let dir: string, prev: string | undefined;
const box: CloudHost = { id: "i-1", provider: "aws", region: "us-west-2", user: "ubuntu", keyPath: "/k", address: "1.1.1.1", deviceId: "dev-1" };

beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), "cast-update-guard-"));
  prev = process.env.CODECAST_DIR;
  process.env.CODECAST_DIR = dir;
  writeHosts([box]);
});
afterEach(() => {
  if (prev === undefined) delete process.env.CODECAST_DIR; else process.env.CODECAST_DIR = prev;
  fs.rmSync(dir, { recursive: true, force: true });
});

test("a machine kept for its records is refused, and one whose reservation nobody could read", async () => {
  expect(await recordsRefusal(box, async () => [{ device_id: "dev-1", reserved_for: "records" }])).toContain("nothing was started or installed on i-1: it is kept for its records (records)");
  writeHosts([box]);
  expect(await recordsRefusal(box, async () => { throw new Error("offline"); })).toContain("could not be read yet");
});

test("an open machine and one the server has never seen go ahead", async () => {
  expect(await recordsRefusal(box, async () => [{ device_id: "dev-1" }])).toBeNull();
  writeHosts([box]);
  expect(await recordsRefusal(box, async () => [{ device_id: "this-laptop" }])).toBeNull();
});

const host = { address: "1.1.1.1", user: "ubuntu" } as RemoteHost;
const ask = (updates: "on" | "off" | "unreadable", version: string | null, confirmed?: string) =>
  updatesOffRefusal(host, "i-1", "linux", "update", confirmed, { updates: () => updates, version: () => version });

test("a machine with automatic updates off is updated only when its id is repeated", () => {
  expect(ask("on", "1.1.700")).toBeNull();
  for (const [updates, version] of [["off", "1.1.700"], ["off", null], ["unreadable", "1.1.700"], ["unreadable", CAST_UNREADABLE]] as const) {
    expect(ask(updates, version)).toContain("cast hosts update i-1 --confirm i-1");
    expect(ask(updates, version, "i-1")).toBeNull();
    expect(ask(updates, version, "i-2")).toContain("nothing was installed");
  }
});

test("a machine without a cast has no setting to respect yet", () => {
  expect(ask("unreadable", null)).toBeNull();
});

test("both commands ask before they wake a machine, and before they install", () => {
  const cli = fs.readFileSync(path.join(import.meta.dir, "cli.ts"), "utf-8");
  for (const [command, install] of [["provision [id]", "await provision("], ["update [id]", "= updateHostCast("]] as const) {
    const at = cli.indexOf(`.command("${command}")`);
    const body = cli.slice(at, cli.indexOf("\n  hosts\n", at));
    const [records, wake, off, put] = ["await recordsRefusal(h)", "await ensureUp(", "updatesOffRefusal(", install].map((s) => body.indexOf(s));
    expect(records).toBeGreaterThan(-1);
    expect(records).toBeLessThan(wake!);
    expect(wake).toBeLessThan(off!);
    expect(off).toBeLessThan(put!);
  }
});
