import { expect, test } from "bun:test";
import { countingSemaphore } from "./semaphore.js";

test("run holds at most `limit` slots and releases on throw", async () => {
  const sem = countingSemaphore(2);
  let active = 0;
  let peak = 0;
  const job = async (fail = false) => {
    active++;
    peak = Math.max(peak, active);
    await new Promise((r) => setTimeout(r, 5));
    active--;
    if (fail) throw new Error("boom");
    return active;
  };
  const results = await Promise.allSettled([sem.run(job), sem.run(() => job(true)), sem.run(job), sem.run(job), sem.run(job)]);
  expect(peak).toBe(2);
  expect(results.map((r) => r.status)).toEqual(["fulfilled", "rejected", "fulfilled", "fulfilled", "fulfilled"]);
  // Every slot came back: two more jobs run at once again.
  peak = 0;
  await Promise.all([sem.run(job), sem.run(job), sem.run(job)]);
  expect(peak).toBe(2);
});

test("a front caller waits ahead of the queue, not behind it", async () => {
  const sem = countingSemaphore(1);
  const finished: string[] = [];
  const job = (name: string) => sem.run(async () => {
    await new Promise((r) => setTimeout(r, 3));
    finished.push(name);
  });
  const queued = Array.from({ length: 8 }, (_, i) => job(`q${i}`));
  const hook = sem.run(async () => {
    await new Promise((r) => setTimeout(r, 3));
    finished.push("hook");
  }, { front: true });
  await Promise.all([...queued, hook]);
  // q0 already held the slot; the front caller is next, before the fifth queued job.
  expect(finished[0]).toBe("q0");
  expect(finished[1]).toBe("hook");
  expect(finished.indexOf("hook")).toBeLessThan(finished.indexOf("q4"));
});

test("a caller in a hurry runs over the limit, queued or not, and the limit holds again after it", async () => {
  const sem = countingSemaphore(1);
  const started: string[] = [];
  const ends = new Map<string, () => void>();
  const job = (name: string, hurry?: AbortSignal) => sem.run(() => {
    started.push(name);
    return new Promise<void>((resolve) => ends.set(name, resolve));
  }, { hurry });
  const hurry = new AbortController();
  const held = job("held");
  const plain = job("plain");
  const queued = job("queued", hurry.signal);
  expect(sem.waiting()).toBe(2);
  hurry.abort();
  const late = job("late", hurry.signal);
  await Promise.resolve();
  expect(sem.waiting()).toBe(1);
  expect(started).toEqual(["held", "queued", "late"]);
  // Two of the three give way before the one slot is free for the plain caller.
  ends.get("queued")!();
  ends.get("late")!();
  await Promise.all([queued, late]);
  expect(started).not.toContain("plain");
  ends.get("held")!();
  await held;
  await Promise.resolve();
  expect(started).toContain("plain");
  ends.get("plain")!();
  await plain;
  expect(sem.waiting()).toBe(0);
});
