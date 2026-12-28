import { beforeEach, describe, expect, test } from "bun:test";
import { getFunctionName } from "convex/server";
import { askMachine, knownOldDaemon, resetRemoteFolders } from "../remoteFolders";

type Row = { executed_at?: number; result?: string | null; error?: string | null };

/** A convex client that records what it was asked and answers each command's row from `rows`. */
function fake(opts: { rows?: Row[]; refuse?: string }) {
  const calls: { name: string; args: any }[] = [];
  let polled = 0;
  const client: any = {
    mutation: async (ref: any, args: any) => {
      calls.push({ name: getFunctionName(ref), args });
      if (opts.refuse) throw new Error(opts.refuse);
      return { command_id: "cmd1" };
    },
    query: async (ref: any, args: any) => {
      calls.push({ name: getFunctionName(ref), args });
      const rows = opts.rows ?? [];
      return rows[Math.min(polled++, rows.length - 1)] ?? null;
    },
  };
  return { client, calls };
}
const ANSWER = JSON.stringify({ home: "/home/b", path: "/home/b", exists: true, dirs: [] });
const always = () => true;

beforeEach(() => resetRemoteFolders());

describe("askMachine", () => {
  test("sends the request for that machine and returns the answer once it is there", async () => {
    const { client, calls } = fake({ rows: [{}, { executed_at: 1, result: ANSWER }] });
    const out = await askMachine(client, "dev-b", { op: "dirs", path: "~/src", hidden: true }, always, 3_000);
    expect(out).toEqual({ kind: "answer", raw: ANSWER });
    expect(calls[0]).toEqual({ name: "users:requestBrowseFolders", args: { device_id: "dev-b", op: "dirs", path: "~/src", hidden: true } });
    expect(calls.filter((c) => c.name === "users:getCommandResult").every((c) => c.args.command_id === "cmd1")).toBe(true);
  });
  test("a search sends only its text", async () => {
    const { client, calls } = fake({ rows: [{ executed_at: 1, result: ANSWER }] });
    await askMachine(client, "dev-b", { op: "find", q: "alp" }, always, 3_000);
    expect(calls[0].args).toEqual({ device_id: "dev-b", op: "find", q: "alp" });
  });
  test("a refusal (offline, not theirs, a backend without the command) is no answer, never a throw", async () => {
    for (const why of ["That machine is offline", "Could not find public function for 'users:requestBrowseFolders'"]) {
      expect(await askMachine(fake({ refuse: why }).client, "dev-b", { op: "find", q: "a" }, always, 100)).toEqual({ kind: "none" });
    }
  });
  test("a machine that does not answer in time is no answer", async () => {
    const { client } = fake({ rows: [{}] });
    const started = Date.now();
    expect(await askMachine(client, "dev-b", { op: "find", q: "a" }, always, 700)).toEqual({ kind: "none" });
    expect(Date.now() - started).toBeLessThan(2_500);
  });
  test("an old daemon is no answer, and is not asked again for a while", async () => {
    const first = fake({ rows: [{ executed_at: 1, error: "Unknown command: browse_folders" }] });
    expect(await askMachine(first.client, "dev-b", { op: "find", q: "a" }, always, 3_000)).toEqual({ kind: "none" });
    expect(knownOldDaemon("dev-b")).toBe(true);
    const second = fake({ rows: [] });
    expect(await askMachine(second.client, "dev-b", { op: "find", q: "b" }, always, 3_000)).toEqual({ kind: "none" });
    expect(second.calls).toEqual([]);
    // Another machine is not silenced by it.
    expect(knownOldDaemon("dev-c")).toBe(false);
    expect((await askMachine(fake({ rows: [{ executed_at: 1, result: ANSWER }] }).client, "dev-c", { op: "find", q: "a" }, always, 3_000)).kind).toBe("answer");
  });
  test("a row that was blanked before it was read is no answer", async () => {
    expect(await askMachine(fake({ rows: [{ executed_at: 1, result: null, error: null }] }).client, "dev-b", { op: "find", q: "a" }, always, 3_000)).toEqual({ kind: "none" });
  });
  test("the daemon's refusal of the path is an answer that holds no listing", async () => {
    expect(await askMachine(fake({ rows: [{ executed_at: 1, error: "path must be absolute or ~-relative" }] }).client, "dev-b", { op: "dirs", path: "x" }, always, 3_000)).toEqual({ kind: "answeredError" });
    expect(await askMachine(fake({ rows: [{ executed_at: 1, error: "could not list folders" }] }).client, "dev-b", { op: "dirs", path: "/x" }, always, 3_000)).toEqual({ kind: "none" });
  });
  test("the wait stops when nobody wants the answer any more", async () => {
    const { client, calls } = fake({ rows: [{}] });
    let wanted = true;
    setTimeout(() => { wanted = false; }, 450);
    const out = await askMachine(client, "dev-b", { op: "find", q: "a" }, () => wanted, 10_000);
    expect(out).toEqual({ kind: "none" });
    const polls = calls.filter((c) => c.name === "users:getCommandResult").length;
    await new Promise((r) => setTimeout(r, 700));
    expect(calls.filter((c) => c.name === "users:getCommandResult").length).toBe(polls);
  });
  test("nothing is read once nobody wants the answer", async () => {
    const { client, calls } = fake({ rows: [{ executed_at: 1, result: ANSWER }] });
    expect(await askMachine(client, "dev-b", { op: "find", q: "a" }, () => false, 3_000)).toEqual({ kind: "none" });
    expect(calls.filter((c) => c.name === "users:getCommandResult")).toHaveLength(0);
  });
});
