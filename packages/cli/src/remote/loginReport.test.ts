import { afterEach, beforeEach, expect, test } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { writeHosts, type CloudHost } from "../browser/cloudHost";
import type { AgentAuthBundle } from "./agentAuth";
import type { AgentAuthPushOutcome } from "./agentAuthOutcome";
import { GONE_FOR_GOOD_MS, KEY_STORE, loginsGoneForGood, LoginWatch } from "./loginsGone";
import { LoginReporter } from "./loginReport";
import type { RemoteHost } from "./session-move";

const PI = "~/.pi/agent/auth.json", CODEX = "~/.codex/auth.json";
const saved = { HOME: process.env.HOME, CODECAST_DIR: process.env.CODECAST_DIR, CODEX_HOME: process.env.CODEX_HOME };
const T0 = Date.now();
let dir: string, state: string, watch: LoginWatch;
const host = (n: number, more: Partial<CloudHost> = {}): CloudHost => ({ id: `i-${n}`, deviceId: `box-${n}`, provider: "aws", region: "us-west-2", user: "ubuntu", keyPath: "/k", address: `198.51.100.${n}`, reservationReadAt: Date.now(), ...more });
const remote = (n: number) => ({ address: `198.51.100.${n}`, user: "ubuntu", keyPath: "/k", remoteBaseDir: "/w" }) as RemoteHost;
const bundle = (files: string[], absent: string[] = []): AgentAuthBundle => ({ origin: { user_id: "u", device_id: "mac-1", pushed_at: "" }, files: files.map((p) => ({ path: p, content: "x", mode: 0o600 })), absent, codexTrustPaths: [] });
const ok = (more: Partial<AgentAuthPushOutcome> = {}): AgentAuthPushOutcome => ({ pushed: true, kept: [], ...more });
const reporter = () => new LoginReporter({ dir: state, deviceId: () => "mac-1" });
const at = (name: string) => path.join(dir, name.slice(2));
const put = (name: string) => { fs.mkdirSync(path.dirname(at(name)), { recursive: true }); fs.writeFileSync(at(name), "{}"); };

beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), "cast-login-report-"));
  state = path.join(dir, ".codecast");
  process.env.HOME = dir;
  process.env.CODECAST_DIR = state;
  delete process.env.CODEX_HOME;
  fs.mkdirSync(state);
  put(PI);
  put(CODEX);
  writeHosts([host(1), host(2), host(3, { reservedFor: "records" }), host(4, { logins: { off: ["pi"] } })]);
  watch = new LoginWatch({ dir: state, home: () => dir, env: {} });
  watch.look(T0);
});
afterEach(() => {
  for (const [k, v] of Object.entries(saved)) if (v === undefined) delete process.env[k]; else process.env[k] = v;
  fs.rmSync(dir, { recursive: true, force: true });
});

test("a login that is gone names the machines that lose it and when, and nothing for logins never here", () => {
  const r = reporter();
  expect(r.report(T0)).toEqual({ leaving: [], refused: [] });
  fs.rmSync(at(PI));
  watch.look(T0 + 1000);
  expect(r.report(T0 + 2000)).toEqual({ leaving: [{ login: "pi", since: T0 + 1000, at: T0 + 1000 + GONE_FOR_GOOD_MS, machines: ["box-1", "box-2"], stays: ["box-3"] }], refused: [] });
});

test("the login coming back takes the notice down", () => {
  const r = reporter();
  fs.rmSync(at(PI));
  watch.look(T0 + 1000);
  put(PI);
  watch.look(T0 + 2000);
  expect(r.report(T0 + 3000).leaving).toEqual([]);
});

test("once it goes, each machine leaves the notice as it is reached, also after a restart", () => {
  const r = reporter(), late = T0 + 2000 + GONE_FOR_GOOD_MS;
  r.report(T0);
  fs.rmSync(at(PI));
  watch.look(T0 + 1000);
  r.pushed(remote(1), bundle([], [PI]), ok({ errors: [`${PI}:disk full`] }), late);
  expect(r.report(late).leaving).toMatchObject([{ machines: ["box-1", "box-2"], removing: true }]);
  r.pushed(remote(1), bundle([], [PI]), ok({ deleted: 1 }), late);
  expect(reporter().report(late).leaving).toMatchObject([{ machines: ["box-2"], removing: true }]);
  r.pushed(remote(2), bundle([], [PI]), ok({ deleted: 1 }), late);
  expect(r.report(late).leaving).toEqual([]);
});

test("a login another laptop is on record for names that laptop, and is not counted as leaving that machine", () => {
  const r = reporter();
  r.pushed(remote(1), bundle([PI, CODEX]), ok({ kept: [`${CODEX} other-mac`], onRecord: { [CODEX]: "mac-2" } }), T0);
  r.pushed(remote(1), bundle([PI, CODEX]), ok({ kept: [`${CODEX} other-mac`], onRecord: { [CODEX]: "mac-2" } }), T0 + 5000);
  expect(r.report(T0 + 6000).refused).toEqual([{ login: "codex", machine: "box-1", on_record: "mac-2", at: T0 }]);
  fs.rmSync(at(CODEX));
  watch.look(T0 + 7000);
  expect(r.report(T0 + 8000)).toMatchObject({ leaving: [{ login: "codex", machines: ["box-2", "box-4"] }], refused: [] });
  put(CODEX);
  watch.look(T0 + 9000);
  r.pushed(remote(1), bundle([PI, CODEX]), ok({ files: 2 }), T0 + 9000);
  expect(r.report(T0 + 9500).refused).toEqual([]);
});

test("a failed push, and a machine that only gets renewals, change nothing", () => {
  const r = reporter();
  r.pushed(remote(1), bundle([CODEX]), { pushed: false, kept: [], onRecord: { [CODEX]: "mac-2" } });
  r.pushed(remote(3), bundle([CODEX]), ok({ said: "in step", onRecord: { [CODEX]: "mac-2" } }));
  expect(r.report().refused).toEqual([]);
});

test("Keep ends the removal until the login was back, and an answer about an earlier time says nothing", () => {
  const r = reporter();
  r.report(T0);
  fs.rmSync(at(PI));
  watch.look(T0 + 1000);
  expect(r.answer([{ login: "pi", since: T0, says: "remove", at: 1 }, null, { login: "pi", since: T0 + 1000, says: "maybe" }])).toEqual([]);
  expect(r.answer([{ login: "pi", since: T0 + 1000, says: "keep", at: 1 }])).toEqual(["pi: stays on the machines"]);
  expect(r.answer([{ login: "pi", since: T0 + 1000, says: "keep", at: 1 }])).toEqual([]);
  expect(r.report(T0 + 2000).leaving).toEqual([]);
  expect(loginsGoneForGood(state, T0 + 3 * GONE_FOR_GOOD_MS).has(PI)).toBe(false);
  put(PI);
  watch.look(T0 + 3000);
  fs.rmSync(at(PI));
  watch.look(T0 + 4000);
  expect(r.report(T0 + 5000).leaving).toMatchObject([{ login: "pi", since: T0 + 4000 }]);
});

test("Remove now starts it at once", () => {
  const r = reporter();
  r.report(T0);
  fs.rmSync(at(PI));
  watch.look(T0 + 1000);
  expect(r.answer([{ login: "pi", since: T0 + 1000, says: "remove", at: 1 }])).toHaveLength(1);
  expect([...loginsGoneForGood(state)]).toEqual([PI]);
  expect(r.report(T0 + 2000).leaving).toMatchObject([{ login: "pi", removing: true }]);
});

test("the provider keys leave the notice as each machine's store is cleared", () => {
  const store = path.join(state, "provider-keys.json"), r = reporter();
  fs.writeFileSync(store, "{}");
  watch.look(T0 + 1000);
  fs.rmSync(store);
  watch.look(T0 + 2000);
  expect(r.report(T0 + 3000).leaving).toMatchObject([{ login: KEY_STORE, machines: ["box-1", "box-2", "box-4"] }]);
  for (const n of [1, 2, 4]) r.keysCleared(remote(n));
  expect(r.report(T0 + 3000).leaving).toEqual([]);
});

test("a login whose wait ended before this file began is left out", () => {
  fs.rmSync(at(PI));
  watch.look(T0 + 1000);
  expect(reporter().report(T0 + 2 * GONE_FOR_GOOD_MS).leaving).toEqual([]);
});

test("it is sent when it changed or half an hour passed, and again while no beat took it", () => {
  const r = reporter();
  expect(r.next(T0)).toBeDefined();
  r.next(T0 + 1000)!.sent();
  expect(r.next(T0 + 2000)).toBeUndefined();
  fs.rmSync(at(PI));
  watch.look(T0 + 3000);
  expect(r.next(T0 + 4000)!.report.leaving).toHaveLength(1);
  r.next(T0 + 4000)!.sent();
  expect(r.next(T0 + 5000)).toBeUndefined();
  expect(r.next(T0 + 4000 + 30 * 60_000)).toBeDefined();
});

test("a registry or an answers file it cannot use costs the report, never the beat", () => {
  const broken = new LoginReporter({ dir: state, deviceId: () => "mac-1", hosts: () => { throw new Error("no registry"); } });
  expect(broken.next()).toBeUndefined();
  const r = reporter();
  fs.rmSync(at(PI));
  watch.look(T0 + 1000);
  fs.mkdirSync(path.join(state, "logins-gone-answers.json", "in-the-way"), { recursive: true });
  expect(r.answer([{ login: "pi", since: T0 + 1000, says: "keep", at: 1 }])).toEqual([]);
  expect(r.next(T0 + 2000)!.report.leaving).toHaveLength(1);
});

test("the report holds kinds, machines and times only", () => {
  const r = reporter();
  fs.writeFileSync(at(CODEX), JSON.stringify({ tokens: { account_id: "acct-secret" } }));
  r.pushed(remote(1), { ...bundle([]), files: [{ path: CODEX, content: "acct-secret", mode: 0o600 }] }, ok({ onRecord: { [CODEX]: "mac-2" } }));
  fs.rmSync(at(PI));
  watch.look(T0 + 1000);
  expect(JSON.stringify(r.report()) + fs.readFileSync(path.join(state, "login-report.json"), "utf-8")).not.toContain("acct-secret");
});
