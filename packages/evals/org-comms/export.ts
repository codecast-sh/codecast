#!/usr/bin/env bun
// Every row of a prod table created since a time, one JSON object per line.
//
//   bun packages/evals/org-comms/export.ts <table> --since <ms> --out <file>
//        [--fields a,b,c] [--where field=value]
//
// `convex data` returns the newest N rows and has no time bound, so on a busy
// week N rows can be two days (60,000 messages reached back 46 hours on
// 2026-12-22). This pages newest first until a row is older than --since, and
// exits nonzero, leaving the old file alone, when it cannot get that far.
// --fields and --where drop the rest before anything touches the disk.
// Who may read production is run.sh's rule, asked first (scripts/convex-prod-key-rule.sh).
// The weekly check is a named run there, and its key comes from the vault unless the shell carries one.
import { spawnSync } from "child_process";
import { createWriteStream, renameSync } from "fs";
import { once } from "events";
import { join } from "path";
import { parseArgs } from "util";
import { readCredentials } from "../../convex/scripts/prod-diff";

const { values, positionals } = parseArgs({
  allowPositionals: true,
  options: { since: { type: "string" }, out: { type: "string" }, fields: { type: "string" }, where: { type: "string" } },
});
const table = positionals[0];
const since = Number(values.since);
if (!table || !values.out || !Number.isFinite(since)) {
  console.error("usage: export.ts <table> --since <ms> --out <file> [--fields a,b] [--where field=value]");
  process.exit(2);
}
const fields = values.fields?.split(",");
const [whereField, whereValue] = values.where?.split(/=(.*)/s) ?? [];
// What the rule judges: the table, and how much of it is kept.
const call = [table, ...(values.where === undefined ? [] : ["--where", values.where]), ...(values.fields === undefined ? [] : ["--fields", values.fields])];
const asked = spawnSync("bash", [join(import.meta.dir, "../../../scripts/convex-prod-key-rule.sh"), "export.ts", ...call], { stdio: "inherit" });
if (asked.error) console.error(`export.ts: the rule for the production key could not be asked, so nothing was read: ${asked.error.message}`);
if (asked.status !== 0) process.exit(2);
if (process.env.CODECAST_PROD_RUN && !process.env.CONVEX_SELF_HOSTED_ADMIN_KEY) {
  // Start again with the vault's key in the environment, past any older one in packages/convex/.env.local.
  const ran = spawnSync("bash", [join(import.meta.dir, "../../../scripts/convex-prod-env.sh"), String(since), values.out, ...call], { stdio: "inherit" });
  if (ran.error) console.error(`export.ts: the vault could not be asked for the key, so nothing was read: ${ran.error.message}`);
  process.exit(ran.status ?? 1);
}
const { url, key } = readCredentials();
if (!key) throw new Error("CONVEX_SELF_HOSTED_ADMIN_KEY is not set (env or packages/convex/.env.local)");

type Page = { page: Record<string, unknown>[]; isDone: boolean; continueCursor: string };

async function readPage(cursor: string | null, numItems: number): Promise<Page> {
  const res = await fetch(`${url}/api/query`, {
    method: "POST",
    headers: { "Content-Type": "application/json", Authorization: `Convex ${key}` },
    body: JSON.stringify({
      path: "_system/cli/tableData",
      args: { table, order: "desc", paginationOpts: { cursor, numItems } },
      format: "json",
    }),
    signal: AbortSignal.timeout(120_000),
  });
  const body = (await res.json().catch(() => null)) as { status?: string; value?: Page; errorMessage?: string } | null;
  if (!res.ok || body?.status !== "success") throw new Error(`HTTP ${res.status} ${body?.errorMessage ?? ""}`);
  return body.value!;
}

// A page over the read limit fails whole, so ask for half and carry on.
let size = 2000;
async function nextPage(cursor: string | null): Promise<Page> {
  for (let attempt = 0; ; attempt++) {
    try {
      return await readPage(cursor, size);
    } catch (e) {
      if (attempt >= 6) throw e;
      size = Math.max(50, size >> 1);
      await Bun.sleep(500 * 2 ** attempt);
    }
  }
}

const tmp = `${values.out}.tmp`;
const file = createWriteStream(tmp, { mode: 0o600 });
let cursor: string | null = null;
let read = 0, kept = 0;
for (let done = false; !done; ) {
  const page = await nextPage(cursor);
  let text = "";
  for (const row of page.page) {
    if ((row._creationTime as number) < since) { done = true; break; }
    read++;
    if (whereField && row[whereField] !== whereValue) continue;
    kept++;
    text += JSON.stringify(fields ? Object.fromEntries(fields.map((f) => [f, row[f]])) : row) + "\n";
  }
  if (text && !file.write(text)) await once(file, "drain");
  done ||= page.isDone;
  cursor = page.continueCursor;
}
file.end();
await once(file, "finish");
renameSync(tmp, values.out);
console.log(`${table}: ${read} rows since ${new Date(since).toISOString()}, ${kept} kept`);
