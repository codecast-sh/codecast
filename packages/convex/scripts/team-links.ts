#!/usr/bin/env bun
// Turn a team's session links off, or links from that run on again
// (convex/teamLinks.ts does the writing), for a person who decided it.
//
//   bun scripts/team-links.ts off --team <id> --by <user id> --out <dir> [--since <time>] [--only <file>] [--go]
//   bun scripts/team-links.ts on  --team <id> --by <user id> --out <dir> --only <file> [--go]
//
// Without --go it counts and changes nothing. Sessions on a public profile,
// links turned on after --since and links to single messages stay on. The screen shows counts alone. <dir>,
// readable by its owner only, holds:
//   team-links-off.jsonl   each link turned off, with what turns it on again: keep it private
//   team-links-on.jsonl    each link turned on again
//   team-links-would.jsonl what a dry run would turn off
//   team-links-left.jsonl  each session left as it is, with the reason
//   team-links-sent.jsonl  each batch, as it is sent
// `off --only` takes any file holding full session ids. `on --only` takes
// lines of team-links-off.jsonl. The first batch that fails ends the run;
// running a step again skips what is done.
import { readFileSync } from "node:fs";
import { parseArgs } from "node:util";
import { convexRun, idsIn, privateFiles, type Run } from "./session-links";

const BATCH = 25;
type Link = { id: string; token: string };
type Row = { id: string; result: string; token?: string; at?: number };
export type Opts = { mode: "off" | "on"; team: string; by: string; go: boolean; only?: string; since?: number };

export async function teamLinks(o: Opts, run: Run, keep: (name: string, lines: object[]) => void, say: (line: string) => void, pause = 1000): Promise<Record<string, number>> {
  const total: Record<string, number> = {};
  const count = (k: string, n = 1) => (total[k] = (total[k] ?? 0) + n);
  const leave = (rows: Row[]) => { keep("left", rows.map(({ id, result }) => ({ id, why: result }))); for (const r of rows) count(r.result); };
  const since = o.since === undefined ? {} : { since: o.since };
  let batches: { ids: string[]; args: object }[];
  const cut = <T,>(list: T[]) => Array.from({ length: Math.ceil(list.length / BATCH) }, (_, i) => list.slice(i * BATCH, (i + 1) * BATCH));
  if (o.mode === "on") {
    const links = [...new Map((o.only ?? "").split("\n").filter(Boolean).map((l) => JSON.parse(l) as Link).map(({ id, token }) => [id, { id, token }])).values()];
    batches = cut(links).map((links) => ({ ids: links.map((l) => l.id), args: { links } }));
  } else {
    const on = new Set<string>(), left = new Map<string, Row>();
    for (let cursor: string | null = null, page; ; cursor = page.cursor) {
      page = await run("teamLinks:find", { team_id: o.team, ...since, cursor });
      for (const id of page.ids) on.add(id);
      for (const r of page.left_out) left.set(r.id, r);
      if (!page.cursor) break;
    }
    const only = o.only === undefined ? null : idsIn(o.only);
    if (only) count("named_without_a_link_here", only.filter((id) => !on.has(id) && !left.has(id)).length);
    const named = (id: string) => !only || only.includes(id);
    leave([...left.values()].filter((r) => named(r.id)));
    batches = cut([...on].filter(named)).map((ids) => ({ ids, args: { ids } }));
  }
  for (const [i, { ids, args }] of batches.entries()) {
    if (!o.go) { keep("would", ids.map((id) => ({ id }))); count("would", ids.length); continue; }
    keep("sent", [{ sent_at: Date.now(), mode: o.mode, ids }]);
    const rows: Row[] = await run(o.mode === "off" ? "teamLinks:turnOff" : "teamLinks:turnBackOn", { team_id: o.team, by: o.by, ...(o.mode === "off" ? since : {}), ...args });
    const done = rows.filter((r) => r.result === "done");
    keep(o.mode, done.map(({ id, token, at }) => ({ id, ...(token ? { token } : {}), at })));
    count("done", done.length);
    leave(rows.filter((r) => r.result !== "done"));
    if (i % 10 === 9) say(`${i + 1} of ${batches.length} batches: ${JSON.stringify(total)}`);
    if (i + 1 < batches.length) await new Promise((r) => setTimeout(r, pause));
  }
  say(`${o.go ? "finished" : "dry run, nothing changed"}: ${JSON.stringify(total)}`);
  return total;
}

if (import.meta.main) {
  const { positionals, values: f } = parseArgs({ allowPositionals: true, options: { team: { type: "string" }, by: { type: "string" }, out: { type: "string" }, only: { type: "string" }, since: { type: "string" }, go: { type: "boolean", default: false } } });
  const mode = positionals[0];
  if (positionals.length !== 1 || (mode !== "off" && mode !== "on") || !f.team || !f.by || !f.out || (mode === "on" && (!f.only || f.since)) || (f.since && Number.isNaN(Date.parse(f.since)))) {
    console.error("See the top of scripts/team-links.ts for how to run this.");
    process.exit(2);
  }
  const files = privateFiles(f.out);
  await teamLinks({ mode, team: f.team, by: f.by, go: f.go!, since: f.since ? Date.parse(f.since) : undefined, only: f.only ? readFileSync(f.only, "utf-8") : undefined }, convexRun, (name, lines) => files(`team-links-${name}.jsonl`, lines), (l) => console.log(l)).catch((e) => {
    console.error(`stopped: ${e.message}. The batch that ends team-links-sent.jsonl may have gone through; the ones before it are done and listed.`);
    process.exit(1);
  });
}
