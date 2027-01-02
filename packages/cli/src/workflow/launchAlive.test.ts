import { expect, test } from "bun:test";
import { PREPARING_GONE_MS, PREPARING_REPORT_MS } from "@codecast/shared/contracts/runStart";
import { reportingAlive } from "./launchAlive.js";

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

test("a launcher reports at once and again while it waits, and stops when the worktree stands", async () => {
  let reports = 0;
  const got = await reportingAlive(async () => { reports++; }, async () => { await sleep(120); return "stands"; }, 20);
  expect(got).toBe("stands");
  expect(reports).toBeGreaterThanOrEqual(3);
  const after = reports;
  await sleep(80);
  expect(reports).toBe(after);
});

test("a report that fails or never answers holds up nothing, and the work's own failure comes through", async () => {
  expect(await reportingAlive(() => Promise.reject(new Error("offline")), async () => 1, 5)).toBe(1);
  expect(await reportingAlive(() => new Promise(() => {}), async () => 2, 5)).toBe(2);
  await expect(reportingAlive(async () => {}, async () => { throw new Error("no worktree"); }, 5)).rejects.toThrow("no worktree");
});

test("a machine may miss several reports before it counts as gone", () => {
  expect(PREPARING_GONE_MS).toBeGreaterThanOrEqual(4 * PREPARING_REPORT_MS);
});
