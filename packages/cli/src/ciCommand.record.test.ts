// A CI run's verdict waits for its job logs to be stored, and its host and the landing with it: the logs go up side by
// side, each still on its own job.
import { afterAll, expect, test } from "bun:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import zlib from "node:zlib";
import { recordVerdict } from "./ciCommand";

const dir = fs.mkdtempSync(path.join(os.tmpdir(), "ci-record-"));
let open = 0, most = 0, stored: any = null;
const server = Bun.serve({ port: 0, async fetch(req) {
  if (new URL(req.url).pathname === "/cli/ci/record") { stored = await req.json(); return Response.json({ written: true }); }
  most = Math.max(most, ++open);
  const text = zlib.gunzipSync(new Uint8Array(await req.arrayBuffer())).toString();
  // The first ones take longest, so an answer never comes in the order asked.
  await Bun.sleep(text.includes("log of job-0") ? 150 : 40);
  open--;
  return Response.json({ upload_id: `id of ${text.trim()}` });
} });
afterAll(() => { server.stop(true); fs.rmSync(dir, { recursive: true, force: true }); });

test("job logs are uploaded side by side, a dozen at most, and each stays with its job", async () => {
  fs.mkdirSync(path.join(dir, "jobs"));
  const jobs = Array.from({ length: 36 }, (_, i) => {
    if (i !== 5) fs.writeFileSync(path.join(dir, "jobs", `job-${i}.log`), `log of job-${i}\n`);
    return { name: `job-${i}`, counts: true, conclusion: "success", seconds: 1, failing: [], log: `jobs/job-${i}.log` };
  });
  const file = path.join(dir, "verdict.json");
  fs.writeFileSync(file, JSON.stringify({ version: 1, repository: "o/r", sha: "a".repeat(40), name: "ci", kind: "landing", host: "h", run_id: "castci-1", started_at: 1, finished_at: 2, status: "completed", conclusion: "success", jobs }));
  const said: string[] = [];
  await recordVerdict({ getCliEndpoint: () => ({ siteUrl: `http://127.0.0.1:${server.port}`, apiToken: "t" }), detectCurrentSessionId: () => null }, file, (l) => said.push(l));
  expect(stored.jobs.map((j: any) => [j.name, j.log_storage_id])).toEqual(jobs.map((j, i) => [j.name, i === 5 ? undefined : `id of log of job-${i}`]));
  expect(said).toEqual(["job-5: no log at jobs/job-5.log; recording the job without one"]);
  expect(most).toBeGreaterThan(1);
  expect(most).toBeLessThanOrEqual(12);
});

test("a red run whose failures are too long to store is recorded red, its texts cut first", async () => {
  const failing = (n: number, size: number) => Array.from({ length: n }, (_, i) => ({ job: "t", test: `test ${i}`, assertion: `wrong ${"a".repeat(size)}`, file: "a.test.ts", line: i, excerpt: `${"b".repeat(size)} end` }));
  const record = async (jobs: unknown[]) => {
    const file = path.join(dir, "red.json");
    fs.writeFileSync(file, JSON.stringify({ version: 1, repository: "o/r", sha: "b".repeat(40), name: "ci", kind: "landing", host: "h", run_id: "castci-2", started_at: 1, finished_at: 2, status: "completed", conclusion: "failure", jobs }));
    await recordVerdict({ getCliEndpoint: () => ({ siteUrl: `http://127.0.0.1:${server.port}`, apiToken: "t" }), detectCurrentSessionId: () => null }, file, () => {});
    expect(stored.conclusion).toBe("failure");
    expect(JSON.stringify(stored).length).toBeLessThan(800_000);
    return stored.jobs;
  };
  const job = { name: "t", counts: true, conclusion: "failure", seconds: 1 };
  // One failure of 2 MB, as on 2027-01-02: named and explained, beside a short one left whole.
  const [one] = await record([{ ...job, failing: [...failing(1, 2_000_000), ...failing(1, 10)] }]);
  expect(one.failing[0]).toMatchObject({ test: "test 0", assertion: `wrong ${"a".repeat(3994)}…` });
  expect(one.failing[0].excerpt.endsWith(" end")).toBe(true);
  expect(one.failing[1]).toEqual(failing(1, 10)[0]);
  expect(one.note).toBeUndefined();
  // Ten thousand failures: the first of them, and how many more there are.
  const [many] = await record([{ ...job, note: "failed", failing: failing(10_000, 400) }]);
  expect(many.failing).toHaveLength(20);
  expect(many.note).toBe("failed; 9980 more failures are in the log");
});
