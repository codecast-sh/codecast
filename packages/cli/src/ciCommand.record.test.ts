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
