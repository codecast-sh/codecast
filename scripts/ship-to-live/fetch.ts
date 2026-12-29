// Pull the rows the Ship → Live page reads into <dir>, one .jsonl per table: codecast's read-only queries
// (packages/convex/convex/shipToLive.ts), called as the person this machine's cast is signed in as, one team at a time.
// They must be a member of each team; a refused read ends the run and leaves the last pull in place.
import fs from "node:fs";
import path from "node:path";
import { apiPost, type PublishDeps } from "../../packages/cli/src/castApi.ts";
import { defaultConfigDir, readAuthConfig } from "../../packages/cli/src/config/readAuthConfig.ts";
import { teamIdForFlag } from "../../packages/cli/src/resolveWorkspace.ts";

const TEAMS = ["Codecast", "Union"];
/** Past measure.py's READ_CUT (the 14 trend days and 3 more), so the page can tell the window was covered. The server gives 31 at most. */
const WINDOW_DAYS = 20;
/** Each table's route, and the time its rows are ordered by. */
const TABLES = [
  ["workflow_runs", "runs", "created_at"],
  ["repo_lease_grants", "grants", "granted_at"],
  ["ci_leases", "ciLeases", "queued_at"],
  ["deploys", "deploys", "created_at"],
] as const;

const dir = process.argv[2];
if (!dir) { console.error("usage: fetch.ts <dir>"); process.exit(2); }
const config = readAuthConfig(defaultConfigDir());
if (!config?.auth_token || !config.convex_url) { console.error("Not authenticated: cast auth"); process.exit(1); }
const deps: PublishDeps = { getCliEndpoint: () => ({ siteUrl: config.convex_url!.replace(".cloud", ".site"), apiToken: config.auth_token! }), detectCurrentSessionId: () => null };
const read = (route: string, body: Record<string, unknown>) => apiPost(deps, route, body, { read: true, retries: 3 });

const started = Date.now();
const since = started - WINDOW_DAYS * 86_400_000;
const teams = await Promise.all(TEAMS.map((name) => teamIdForFlag(() => read("/cli/teams", {}), name)));
const files = await Promise.all(TABLES.map(async ([table, route, at]) => {
  // By id, the last copy kept: a run that moves while the pages are read comes again on a later one.
  const rows = new Map<string, any>();
  let pages = 0;
  for (const [i, team_id] of teams.entries()) {
    let cursor: string | null = null;
    do {
      const page = await read(`/cli/ship-to-live/${route}`, { team_id, since, cursor });
      pages++;
      for (const r of page.rows) rows.set(r._id, r);
      // The count is of every team's runs, so the first team's answer says it.
      if (i === 0 && page.without_workspace) console.error(`fetch.ts: ${page.without_workspace} runs of the window carry no workspace key: no team's read returns them`);
      cursor = page.cursor;
    } while (cursor);
  }
  return { table, pages, lines: [...rows.values()].sort((a, b) => b[at] - a[at]).map((r) => JSON.stringify(r) + "\n") };
}));
fs.mkdirSync(dir, { recursive: true });
for (const { table, lines } of files) {
  const file = path.join(dir, `${table}.jsonl`);
  fs.writeFileSync(`${file}.tmp`, lines.join(""));
  fs.renameSync(`${file}.tmp`, file);
}
console.error(`${files.map((f) => `${f.table} ${f.lines.length} rows in ${f.pages} pages`).join(", ")}; ${((Date.now() - started) / 1000).toFixed(1)}s`);
