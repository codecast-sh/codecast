#!/usr/bin/env bun
// Turn a team's session links off, or links from that run on again
// (convex/teamLinks.ts does the writing), for a person who decided it.
//
//   bun scripts/team-links.ts off --team <id> --by <user id> --out <dir> [--since <time>] [--only <file>] [--except <file>] [--go]
//   bun scripts/team-links.ts on  --team <id> --by <user id> --out <dir> --only <file> [--go]
//
// Without --go it asks queries, which cannot write, and counts. Sessions on a
// public profile, links turned on after --since, the sessions in --except and
// links to single messages stay on. `on` leaves a link off when anything about
// who can read the session changed after this turned it off. The screen shows
// counts alone. <dir>, readable by its owner only, holds:
//   team-links-list.jsonl  each link, written before it is turned off, with what turns it on again: keep it private
//   team-links-off.jsonl   each link turned off
//   team-links-on.jsonl    each link turned on again
//   team-links-would.jsonl what a dry run would turn off, or on
//   team-links-left.jsonl  each session left as it is, with the reason
//   team-links-sent.jsonl  each batch, as it is sent
// --only and --except take any file holding full session ids. For `on`, --only
// takes lines of team-links-list.jsonl. The first batch that fails ends the
// run; running a step again skips what is done.
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { parseArgs } from "node:util";
import { convexRun, idsIn, privateFiles, type Run } from "./session-links";

const BATCH = 25;
type Link = { id: string; token: string };
type Row = { id: string; result: string; token?: string; at?: number };
export type Opts = { mode: "off" | "on"; team: string; by: string; go: boolean; only?: string; except?: string; since?: number };

const cut = <T,>(list: T[]) => Array.from({ length: Math.ceil(list.length / BATCH) }, (_, i) => list.slice(i * BATCH, (i + 1) * BATCH));
const sha256 = (s: string) => createHash("sha256").update(s).digest("hex");

/** The list's lines, the newest for each session: a link turned off twice has two. */
const linksIn = (text: string): Link[] =>
  [...new Map(text.split("\n").filter(Boolean).map((l) => JSON.parse(l) as Link).map(({ id, token }) => [id, { id, token }])).values()];

export async function teamLinks(o: Opts, run: Run, keep: (name: string, lines: object[]) => void, say: (line: string) => void, pause = 1000): Promise<Record<string, number>> {
  const total: Record<string, number> = {};
  const leave = (rows: Row[]) => {
    keep("left", rows.map(({ id, result }) => ({ id, why: result })));
    for (const r of rows) total[r.result] = (total[r.result] ?? 0) + 1;
  };
  const take = (name: string, rows: Row[]) => {
    keep(name, rows.map(({ id, at }) => ({ id, ...(at ? { at } : {}) })));
    const key = o.go ? "done" : "would";
    total[key] = (total[key] ?? 0) + rows.length;
  };
  const scope = { team_id: o.team, ...(o.since === undefined ? {} : { since: o.since }) };

  /** The team's sessions with a link on, each once. */
  const find = async (): Promise<string[]> => {
    const on = new Set<string>();
    for (let cursor: string | null = null, page; ; cursor = page.cursor) {
      page = await run("teamLinks:find", { ...scope, cursor });
      for (const id of page.ids) on.add(id);
      if (!page.cursor) return [...on];
    }
  };
  /** A batch's rows as they stand now, and how to write the ones that would change. */
  let batches: { look: () => Promise<Row[]>; write: (rows: Row[]) => Promise<Row[]> }[];
  if (o.mode === "on") {
    batches = cut(linksIn(o.only ?? "")).map((links) => ({
      look: () => run("teamLinks:lookOn", { team_id: o.team, links }),
      write: (rows) => run("teamLinks:turnBackOn", { team_id: o.team, by: o.by, links: links.filter((l) => rows.some((r) => r.id === l.id)) }),
    }));
  } else {
    const except = new Set(idsIn(o.except ?? "")), only = o.only === undefined ? null : new Set(idsIn(o.only));
    const on = (await find()).filter((id) => !only || only.has(id));
    leave(on.filter((id) => except.has(id)).map((id) => ({ id, result: "named_to_stay" })));
    batches = cut(on.filter((id) => !except.has(id))).map((ids) => ({
      look: () => run("teamLinks:lookOff", { ...scope, ids }),
      write: async (rows) => {
        // On disk before the write, so an answer that is lost loses no address.
        keep("list", rows.map(({ id, token }) => ({ id, token })));
        return run("teamLinks:turnOff", { ...scope, by: o.by, ids: rows.map((r) => r.id), hashes: rows.map((r) => sha256(r.token!)) });
      },
    }));
  }
  for (const [i, { look, write }] of batches.entries()) {
    const rows = await look();
    leave(rows.filter((r) => r.result !== "would"));
    const would = rows.filter((r) => r.result === "would");
    if (!o.go) take("would", would);
    else if (would.length) {
      keep("sent", [{ sent_at: Date.now(), mode: o.mode, ids: would.map((r) => r.id) }]);
      const wrote = await write(would);
      take(o.mode, wrote.filter((r) => r.result === "done"));
      leave(wrote.filter((r) => r.result !== "done"));
    }
    if (i % 10 === 9) say(`${i + 1} of ${batches.length} batches: ${JSON.stringify(total)}`);
    if (o.go && i + 1 < batches.length) await new Promise((r) => setTimeout(r, pause));
  }
  say(`${o.go ? "finished" : "dry run, nothing changed"}: ${JSON.stringify(total)}`);
  return total;
}

if (import.meta.main) {
  const text = { type: "string" } as const;
  const { positionals, values: f } = parseArgs({ allowPositionals: true, options: { team: text, by: text, out: text, only: text, except: text, since: text, go: { type: "boolean", default: false } } });
  const mode = positionals[0];
  const wrong = mode === "on" ? !f.only || f.since || f.except : mode !== "off" || (f.since && Number.isNaN(Date.parse(f.since)));
  if (positionals.length !== 1 || wrong || !f.team || !f.by || !f.out) {
    console.error("See the top of scripts/team-links.ts for how to run this.");
    process.exit(2);
  }
  const read = (file?: string) => (file ? readFileSync(file, "utf-8") : undefined);
  const files = privateFiles(f.out);
  const opts = { mode, team: f.team, by: f.by, go: f.go!, only: read(f.only), except: read(f.except), since: f.since ? Date.parse(f.since) : undefined } as Opts;
  await teamLinks(opts, convexRun, (name, lines) => files(`team-links-${name}.jsonl`, lines), (l) => console.log(l)).catch((e) => {
    console.error(`stopped: ${e.message}. The batch that ends team-links-sent.jsonl may have gone through; the ones before it are done and listed.`);
    process.exit(1);
  });
}
