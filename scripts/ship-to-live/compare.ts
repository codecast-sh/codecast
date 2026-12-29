// Throwaway (ct-121649, never lands): the old pull's own rows through the old measure.py, and through the new query's
// row functions and the new measure.py, at the same moment. Prints every difference. Writes only to a fresh temp dir.
//   bun scripts/ship-to-live/compare.ts <old data dir> [--key team:<id> ...]   --key: only rows of these workspaces, as the query reads them
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { ciLeaseRow, deployRow, grantRow, runRow } from "../../packages/convex/convex/lib/shipToLiveRows.ts";

const [dir, ...rest] = process.argv.slice(2);
const keys = rest.filter((a) => a !== "--key");
const here = import.meta.dir;
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "ship-to-live-compare-"));
const base = "4b1c7e9d81";
fs.writeFileSync(path.join(tmp, "old.py"), execFileSync("git", ["-C", here, "show", `${base}:scripts/ship-to-live/measure.py`]));
fs.mkdirSync(path.join(tmp, "new")); fs.mkdirSync(path.join(tmp, "old"));
const DAY = 86_400_000;
const T: Array<[string, (r: any) => any, string]> = [["workflow_runs", runRow, "created_at"], ["repo_lease_grants", grantRow, "granted_at"], ["ci_leases", ciLeaseRow, "queued_at"], ["deploys", deployRow, "created_at"]];
const all = new Map(T.map(([t]) => [t, fs.readFileSync(path.join(dir, `${t}.jsonl`), "utf8").split("\n").filter(Boolean).map((l) => JSON.parse(l))]));
const now = Math.max(...all.get("workflow_runs")!.map((r) => r.updated_at));
console.log("measured as of", new Date(now).toISOString());
for (const [t, row, at] of T) {
  const rows = all.get(t)!;
  const by: Record<string, number> = {};
  for (const r of rows) by[r.workspace ?? "(no workspace key)"] = (by[r.workspace ?? "(no workspace key)"] ?? 0) + 1;
  const inWindow = rows.filter((r) => r[at] >= now - 20 * DAY && (!keys.length || keys.includes(r.workspace)));
  const out = inWindow.map(row).filter(Boolean).sort((a, b) => b[at] - a[at]);
  console.log(`${t}: ${rows.length} rows back to ${new Date(Math.min(...rows.map((r) => r[at]))).toISOString()}; ${inWindow.length} in the window; ${out.length} returned, ${(JSON.stringify(out).length / 1e6).toFixed(1)} MB; by workspace`, by);
  fs.writeFileSync(path.join(tmp, "old", `${t}.jsonl`), rows.sort((a, b) => b[at] - a[at]).map((r) => JSON.stringify(r) + "\n").join(""));
  fs.writeFileSync(path.join(tmp, "new", `${t}.jsonl`), out.map((r) => JSON.stringify(r) + "\n").join(""));
}
const measure = (script: string, side: string) => {
  const out = path.join(tmp, `${side}.json`);
  execFileSync("python3", ["-c", `import time,sys,runpy
time.time=lambda: ${now}/1000
sys.argv=["m","--data",${JSON.stringify(path.join(tmp, side))},"--out",${JSON.stringify(out)}]
runpy.run_path(${JSON.stringify(script)}, run_name="__main__")`], { stdio: ["ignore", "ignore", "inherit"], env: { ...process.env, PYTHONHASHSEED: "0" } });
  return JSON.parse(fs.readFileSync(out, "utf8"));
};
const [a, b] = [measure(path.join(tmp, "old.py"), "old"), measure(path.join(here, "measure.py"), "new")];
const gone = new Set(["fail_reason", "team", "runner", "excluded_other_paths"]); // left out on purpose
let n = 0;
const diff = (x: any, y: any, at: string) => {
  if (JSON.stringify(x) === JSON.stringify(y)) return;
  if (x && y && typeof x === "object" && typeof y === "object") {
    for (const k of new Set([...Object.keys(x), ...Object.keys(y)])) if (!gone.has(k)) diff(x[k], y[k], `${at}.${k}`);
    return;
  }
  if (++n <= 150) console.log(at, JSON.stringify(x), "→", JSON.stringify(y));
};
const byId = (o: any) => ({ ...o, runs: Object.fromEntries(o.runs.map((r: any) => [r.id, r])) });
diff(byId(a), byId(b), "");
console.log(`${n} differences over ${a.runs.length} old and ${b.runs.length} new runs. Files: ${tmp}`);
