// A collection registered `large` keeps its pending locks in
// state.shardPending, not state.pending (@platform/engine shards.ts). Every
// path that takes any collection must find them there: an acknowledged lock
// that is never retired holds this window's value over every later push
// (ct-117030, fuzz plan F34).
//
// No codecast collection is large, so this registers one. The registry is read
// once, when the store loads, so the large half runs in a process of its own:
// a store already loaded by another test file keeps its flat registry, and
// this one never reaches the files after it. The same script runs flat too,
// and both must end the same.
import { expect, test } from "bun:test";
import path from "node:path";

const SCRIPT = path.join(import.meta.dir, "fixtures", "largeCollectionLocks.ts");

async function run(shape: "flat" | "large"): Promise<any> {
  const child = Bun.spawn(["bun", SCRIPT, shape], { cwd: path.join(import.meta.dir, "..", ".."), stdout: "pipe", stderr: "pipe" });
  const [out, err] = await Promise.all([new Response(child.stdout).text(), new Response(child.stderr).text()]);
  const line = out.split("\n").find((l) => l.startsWith("RESULT "));
  if (!line) throw new Error(`${shape}: no result\n${err.slice(-3000)}`);
  return JSON.parse(line.slice("RESULT ".length));
}

const [flat, large] = await Promise.all([run("flat"), run("large")]);

test("the script really held its rows and locks sharded, and flat when not registered large", () => {
  expect(flat.home).toEqual({ sharded: false, pending: true });
  expect(large.home).toEqual({ sharded: true, pending: false });
});

for (const [shape, got] of [["flat", flat], ["large", large]] as const) {
  test(`${shape}: an acknowledged edit's lock is stamped, then retired when the log reaches it`, () => {
    expect(got.stamped).toEqual([{ s: "user:me", p: 7 }]);
    expect(got.retired).toEqual({ x: 5, locks: [] });
    // Another writer's value lands once the lock is gone.
    expect(got.laterPush).toBe(9);
  });

  test(`${shape}: an ack that comes after the log passed it retires at once and lands the value the lock hid`, () => {
    expect(got.lateAck).toEqual({ x: 42, locks: [] });
  });

  test(`${shape}: an older write's ack leaves a newer write's lock`, () => {
    expect(got.olderAck).toEqual({ x: 2, held: true, ack: null });
  });

  test(`${shape}: a push under an unacknowledged lock keeps the edit`, () => {
    expect(got.underLock).toEqual({ x: 5, y: 1 });
  });

  test(`${shape}: a single pushed record keeps the edit and lands its other fields`, () => {
    expect(got.record).toEqual({ x: 5, y: 3 });
  });

  test(`${shape}: a settled lock is released, a fresh one is not`, () => {
    expect(got.settled).toEqual({ old: false, fresh: true });
  });

  test(`${shape}: what a lock saw is forgotten by key and by row`, () => {
    expect(got.forgot).toEqual({ before: true, byKey: false, byRow: false });
  });

  test(`${shape}: a pruned row stays out until its exclude is lifted`, () => {
    expect(got.prune).toEqual({ gone: true, heldOut: true, back: 8 });
  });

  test(`${shape}: a push that lifts excludes brings a pruned row back`, () => {
    expect(got.lifted).toEqual({ x: 8, locks: [] });
  });

  test(`${shape}: a change lands though its updated_at did not move, and an unchanged push keeps the table`, () => {
    expect(got.sameStamp).toEqual({ x: 2, unchangedKeepsTable: true });
  });

  test(`${shape}: a sibling window's delete spares a row this window just made`, () => {
    expect(got.siblingDelete).toEqual({ made: true, other: false });
  });

  test(`${shape}: a sibling window's write keeps the lock and its acknowledgement`, () => {
    expect(got.sibling).toEqual({ x: 5, y: 6, ack: [{ s: "user:me", p: 99 }] });
  });
}

test("no collection the acknowledged-lock settle reads flat is registered large", async () => {
  const { CLIENT_SYNC_REGISTRY } = await import("../clientSyncRegistry");
  const { ACK_SETTLED_LOCK_FIELDS } = await import("../ackSettledLocks");
  expect(Object.keys(ACK_SETTLED_LOCK_FIELDS).filter((key) => (CLIENT_SYNC_REGISTRY as any)[key]?.large)).toEqual([]);
});

test("a large collection with a sync transform is refused, since the sharded recipe would drop its rows", async () => {
  const { createLargeSync } = await import("../largeSync");
  const registry = { liveElements: { transform: () => ({}) } };
  expect(() => createLargeSync(registry, (key) => key === "liveElements")).toThrow(/transform is not supported/);
  expect(() => createLargeSync(registry, () => false)).not.toThrow();
});
