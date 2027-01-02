import { expect, test } from "bun:test";
import { mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const scripts = join(import.meta.dir, "../ship-to-live");

function python(script: string, ...args: string[]) {
  const child = Bun.spawnSync(["python3", join(scripts, script), ...args], { stdout: "pipe", stderr: "pipe" });
  if (child.exitCode !== 0) throw new Error(`${script}: ${child.stderr.toString()}`);
}

// page.py also renders a report saved earlier, and what it writes is published. Reports from before
// Dec 29, 2026 hold each run's failure text, team and runner machine.
test("rendering an old saved report publishes no failure text, task, team or runner", () => {
  const dir = mkdtempSync(join(tmpdir(), "ship-to-live-"));
  try {
    const now = Date.now();
    const run = (id: string, repo: string) => ({
      _id: id, repo, change: true, status: "failed", stop_cause: "other", current_node_id: "local_ci",
      created_at: now - 3_600_000, updated_at: now - 1_800_000,
      node_statuses: [{ node_id: "local_ci", status: "failed", visits: 1, started_at: now - 3_000_000, completed_at: now - 1_800_000 }],
    });
    const rows = { workflow_runs: [run("run-codecast", "codecast"), run("run-union", "union")], repo_lease_grants: [], ci_leases: [], deploys: [] };
    for (const [table, list] of Object.entries(rows)) {
      writeFileSync(join(dir, `${table}.jsonl`), list.map((row) => JSON.stringify(row) + "\n").join(""));
    }
    const report = join(dir, "out.json");
    python("measure.py", "--data", dir, "--out", report);

    const old = JSON.parse(readFileSync(report, "utf8"));
    expect(old.runs).toHaveLength(2);
    const private_ = { fail_reason: "SECRET-reason", task: "SECRET-task", team: "SECRET-team", runner: "SECRET-runner" };
    old.runs = old.runs.map((r: object) => ({ ...r, ...private_ }));
    writeFileSync(report, JSON.stringify(old));

    const site = join(dir, "site");
    python("page.py", "--in", report, "--site", site);

    expect(readdirSync(site).sort()).toEqual(["data.json", "index.html", "runs.csv"]);
    for (const file of readdirSync(site)) expect(readFileSync(join(site, file), "utf8")).not.toContain("SECRET");
    const published = JSON.parse(readFileSync(join(site, "data.json"), "utf8")).runs;
    expect(published.map((r: { id: string }) => r.id).sort()).toEqual(["run-codecast", "run-union"]);
    for (const r of published) for (const key of Object.keys(private_)) expect(r).not.toHaveProperty(key);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
