import { afterEach, beforeEach, expect, test } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { writeHosts, type CloudHost } from "../browser/cloudHost";
import { loginsGoneForGood, LoginWatch } from "../remote/loginsGone";
import { signOut } from "./signOut";

const PI = "~/.pi/agent/auth.json";
const saved = { HOME: process.env.HOME, CODECAST_DIR: process.env.CODECAST_DIR };
let dir: string, state: string, asked: string[];
const host = (id: string, more: Partial<CloudHost> = {}): CloudHost => ({ id, provider: "aws", region: "us-west-2", user: "ubuntu", keyPath: "/k", address: "198.51.100.1", reservationReadAt: Date.now(), ...more });
const look = () => new LoginWatch({ dir: state, home: () => dir }).look();
const auth = () => path.join(dir, ".pi/agent/auth.json");
const run = (answer: boolean, terminal = true, login = "pi") => signOut(login, { terminal: () => terminal, ask: async (q) => { asked.push(q); return answer; }, reservations: async () => { throw new Error("offline"); } });

beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), "cast-sign-out-"));
  state = path.join(dir, ".codecast");
  process.env.HOME = dir;
  process.env.CODECAST_DIR = state;
  asked = [];
  fs.mkdirSync(state);
  fs.mkdirSync(path.dirname(auth()), { recursive: true });
  fs.writeFileSync(auth(), "{}");
  writeHosts([host("i-1"), host("i-2", { reservedFor: "records" }), host("i-3", { logins: { off: ["pi"] } }), host("i-4", { reservationReadAt: undefined })]);
  look();
});
afterEach(() => {
  for (const [k, v] of Object.entries(saved)) if (v === undefined) delete process.env[k]; else process.env[k] = v;
  fs.rmSync(dir, { recursive: true, force: true });
});

test("it refuses while the login is here, and until the daemon has seen that it is gone", async () => {
  expect(await run(true)).toEqual({ done: false, lines: [expect.stringContaining("still on this machine")] });
  fs.rmSync(auth());
  expect(await run(true)).toEqual({ done: false, lines: [expect.stringContaining("has not noticed yet")] });
  expect(asked).toEqual([]);
});

test("it names the machines, and only a yes at a terminal removes the login", async () => {
  fs.rmSync(auth());
  look();
  const piped = await run(true, false);
  expect(piped.done).toBe(false);
  expect(piped.lines[0]).toStartWith("pi goes from: i-1.");
  expect(piped.lines[1]).toStartWith("It stays on: i-2, i-4 ");
  expect(piped.lines.at(-1)).toStartWith("Nothing changed: only a person");
  expect(asked).toEqual([]);
  expect((await run(false)).done).toBe(false);
  expect(loginsGoneForGood(state).has(PI)).toBe(false);
  expect((await run(true)).done).toBe(true);
  expect(asked).toHaveLength(2);
  expect([...loginsGoneForGood(state)]).toEqual([PI]);
});

test("for the provider keys it says that a machine's whole store goes", async () => {
  const store = path.join(state, "provider-keys.json");
  fs.writeFileSync(store, "{}");
  look();
  fs.rmSync(store);
  look();
  const said = (await run(true, false, "provider-keys")).lines[0];
  expect(said).toContain("keys set on that machine itself too");
  expect(said).not.toContain("Only the copy");
});

test("with no machine that would lose it, it asks nothing; an unknown login is named", async () => {
  fs.rmSync(auth());
  look();
  writeHosts([host("i-2", { reservedFor: "records" })]);
  expect((await run(true)).lines[0]).toBe("No machine loses pi.");
  expect(asked).toEqual([]);
  expect(run(true, true, "nope")).rejects.toThrow(/unknown login nope; known: codex, /);
});

test("a machine that gets no sign-ins, and one not confirmed for a login that is turned on by name, keep theirs", async () => {
  fs.rmSync(auth());
  look();
  writeHosts([host("i-1"), host("i-5", { alsoForCi: "ci: pool" })]);
  expect((await run(true, false)).lines.slice(0, 2)).toEqual([expect.stringMatching(/^pi goes from: i-1\./), expect.stringMatching(/^It stays on: i-5 /)]);
  writeHosts([host("i-1", { logins: { off: [], also: ["antigravity"] } })]);
  expect((await run(true, true, "antigravity")).lines).toEqual(["No machine loses antigravity.", expect.stringMatching(/^It stays on: i-1 /)]);
  expect(asked).toEqual([]);
});
