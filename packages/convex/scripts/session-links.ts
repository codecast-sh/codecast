#!/usr/bin/env bun
// Turn one person's session links in one team off, or named sessions private,
// for a person who asked for it (convex/sessionLinkSweep.ts does the writing).
//
//   bun scripts/session-links.ts off     --user <id> --team <id> --out <dir> [--first <file> | --only <file>] [--go]
//   bun scripts/session-links.ts messages --user <id> --team <id> --out <dir> [--go]
//   bun scripts/session-links.ts private --user <id> --team <id> --out <dir> --only <file> [--go]
//   bun scripts/session-links.ts under   --user <id> --team <id> --out <dir> --only <file> [--go]
//
// Without --go it asks a query, which cannot write, and counts. Each run takes
// one step, and no step starts another.
//   off       the sessions' own links. It finds the sessions itself and takes
//             those named in --first before the others; with --only it touches
//             just the ones named there. Links to single messages stay on.
//   messages  the person's own links to single messages. Other people's stay on
//             and are counted.
//   private   makes the sessions named in --only private. That closes their
//             message links too, as it does in the app. It refuses to start
//             while one it would change has its own link on: run `off` first.
//             A session that is private already is not touched, nor is one a
//             role holds or that belongs to a team. One where someone else
//             made a message link is left as it is when going private would
//             close that link, so when it was open until then. A private one
//             the team can still read is written, and message links on it stay
//             on, its own maker's and other people's: all counted as still on.
//   under     makes the sessions under those private, at every level, by the
//             same rules. It takes the same --only file as `private`, and
//             goes down only from the ones that are private by then; a dry run
//             goes down from the ones `private` would take as well.
// A file holds full session ids; anything else in it is ignored. The screen
// shows counts alone. <dir>, made readable by its owner only, holds:
//   -would  what a dry run would change
//   (none)  what was changed, as id and time
//   -sent   each batch, as it is sent
//   -left   each session left as it is for a reason, with the reason
//   -open   each of the person's sessions in the team that `messages`,
//           `private` or `under` looked at and on which a link still opens,
//           whatever became of the session, and who made the link. That
//           holds for a run that refuses to start, and for the named sessions
//           `under` goes down from, which it counts apart (named_...). A session
//           outside the person and team is only in -left: its links are not
//           looked at.
// The first batch that fails ends the run; running a step again skips what is
// done.
import { spawnSync } from "node:child_process";
import { appendFileSync, chmodSync, mkdirSync, readFileSync } from "node:fs";
import * as path from "node:path";
import { parseArgs } from "node:util";

const PAUSE_MS = 1000;
export type Run = (fn: string, args: Record<string, unknown>) => any; // the answer, or a promise of it
// A batch is one transaction. The steps that read message links read more a session, so they take fewer.
const STEPS = {
  off: { find: "find", write: "turnOff", batch: 25 },
  messages: { find: "findMessages", write: "turnOffMessages", batch: 5 },
  private: { find: null, write: "makePrivate", batch: 5 },
  under: { find: null, write: "makePrivate", batch: 5 },
} as const;
type Mode = keyof typeof STEPS;
type Opts = { mode: Mode; user: string; team: string; go: boolean; first?: string[]; only?: string[] };
type Row = { id: string; result: string; at?: number; on_profile?: boolean; links?: number; link_on?: boolean; links_on?: number; others_on?: number; by?: string[]; running?: boolean };

/** Full session ids in a text, each once, in order. */
export const idsIn = (text: string): string[] => [...new Set(text.match(/\bjx7[0-9a-z]{29}\b/g) ?? [])];

/** What each file in <dir> gets for these answers (the header says what each is for). */
export const records = (mode: Mode, rows: Row[]): Record<string, object[]> => ({
  [mode]: rows.filter((r) => r.result === "done").map((r) => ({ id: r.id, at: r.at })),
  [`${mode}-would`]: rows.filter((r) => r.result === "would").map((r) => ({ id: r.id })),
  [`${mode}-left`]: rows.filter((r) => !/^(done|would|already_)/.test(r.result)).map((r) => ({ id: r.id, why: r.result })),
  [`${mode}-open`]: rows.filter((r) => r.link_on || r.links_on || r.others_on).map((r) => ({ id: r.id, result: r.result, link_on: r.link_on, links_on: r.links_on, others_on: r.others_on, by: r.by })),
});

export async function sweepLinks(o: Opts, run: Run, trying: (ids: string[]) => void, keep: (rows: Row[], onlyOpen?: boolean) => void, say: (line: string) => void, pause = PAUSE_MS): Promise<Record<string, number>> {
  const scope = { user_id: o.user, team_id: o.team };
  const { find, write, batch: BATCH } = STEPS[o.mode];
  let ids = o.only ?? [];
  const total: Record<string, number> = { sessions: ids.length };
  const others = new Set<string>();
  const add = (k: string, n = 1) => (total[k] = (total[k] ?? 0) + n);
  /** What stays open on these sessions, counted under names of their own when they are not the ones this run is for. */
  const tellOpen = (rows: Row[], of = "") => {
    for (const r of rows) {
      if (r.links_on) add(`${of}message_links_still_on`, r.links_on);
      if (r.others_on) add(`${of}other_peoples_message_links_still_on`, r.others_on);
      if (r.link_on) add(`${of}own_link_still_on`);
      for (const person of r.by ?? []) others.add(person);
    }
    if (others.size) total.other_people = others.size;
  };
  /** Answers a real run got before writing. Each is replaced by the write's own answer; one still here when a run stops is told then. */
  const asked = new Map<string, Row>();
  const tell = (rows: Row[]) => {
    keep(rows);
    for (const r of rows) {
      asked.delete(r.id);
      add(r.result);
      if (r.on_profile) add("on_public_profile");
      if (r.links) add("message_links", r.links);
      if (r.running) add("agent_at_work_now");
    }
    tellOpen(rows);
  };
  const look = async (batch: string[]): Promise<Row[]> => run("sessionLinkSweep:look", { ...scope, step: write, ids: batch });

  const work = async () => {
    if (find && !o.only) {
      const met = new Set<string>(), found: string[] = [];
      for (let cursor: string | null = null, page; ; cursor = page.cursor) {
        page = await run(`sessionLinkSweep:${find}`, { ...scope, cursor });
        // A session can come back on a later page.
        const fresh = <T,>(list: T[], id: (x: T) => string) => list.filter((x) => !met.has(id(x)) && met.add(id(x)));
        found.push(...fresh<string>(page.ids, (id) => id));
        const left = fresh<Row>(page.left_out, (r) => r.id);
        keep(left);
        for (const { result } of left) add(`left_out_${result}`);
        total.sessions = found.length;
        if (!page.cursor) break;
      }
      const first = new Set(o.first ?? []), here = new Set(found);
      ids = [...(o.first ?? []).filter((id) => here.has(id)), ...found.filter((id) => !first.has(id))];
      if (first.size) say(`${[...first].filter((id) => here.has(id)).length} of the ${first.size} named first have a link on`);
    }
    if (o.mode === "under") {
      const from: string[] = [];
      for (let i = 0; i < ids.length; i += BATCH) {
        const named = await look(ids.slice(i, i + BATCH));
        keep(named, true);
        tellOpen(named, "named_sessions_");
        from.push(...named.filter((r) => r.result === "already_private" || (!o.go && r.result === "would")).map((r) => r.id));
      }
      const seen = new Set(ids), found: string[] = [];
      total.sessions = 0;
      for (let level = from; level.length; ) {
        const next: string[] = [];
        for (let i = 0; i < level.length; i += BATCH) {
          const { ids: few, more } = await run("sessionLinkSweep:under", { ids: level.slice(i, i + BATCH) });
          next.push(...few);
          for (const id of more) {
            for (let cursor: string | null = null, page; ; cursor = page.cursor) {
              page = await run("sessionLinkSweep:underOne", { id, cursor });
              next.push(...page.ids);
              if (!page.cursor) break;
            }
          }
        }
        level = [...new Set(next)].filter((id) => !seen.has(id));
        for (const id of level) seen.add(id), found.push(id);
        total.sessions = found.length;
      }
      say(`went down from ${from.length} of the ${ids.length} named sessions, found ${found.length} under them`);
      ids = found;
    }
    // Nothing is made private while one of these sessions can still be opened by its own link.
    if (write === "makePrivate" && o.go) {
      for (let i = 0; i < ids.length; i += BATCH) for (const r of await look(ids.slice(i, i + BATCH))) asked.set(r.id, r);
      const on = [...asked.values()].filter((r) => r.result === "would" && r.link_on).length;
      if (on) throw new Error(`nothing changed, ${on} of these sessions still have their own link on: run off first`);
    }
    for (let i = 0; i < ids.length; i += BATCH) {
      const batch = ids.slice(i, i + BATCH);
      if (o.go) trying(batch);
      tell(await (o.go ? run(`sessionLinkSweep:${write}`, { ...scope, ids: batch }) : look(batch)));
      if (o.go && i + BATCH < ids.length) await new Promise((r) => setTimeout(r, pause));
      if ((i / BATCH) % 10 === 9) say(`${Math.min(i + BATCH, ids.length)} of ${ids.length}: ${JSON.stringify(total)}`);
    }
  };
  // However a run ends, what it learned until then is counted here and is in the files.
  try {
    await work();
  } catch (e) {
    keep([...asked.values()], true);
    tellOpen([...asked.values()]);
    say(`stopped, up to here: ${JSON.stringify(total)}`);
    throw e;
  }
  say(`${o.go ? "finished" : "dry run, nothing changed"}: ${JSON.stringify(total)}`);
  return total;
}

if (import.meta.main) {
  const { positionals, values: f } = parseArgs({ allowPositionals: true, options: { user: { type: "string" }, team: { type: "string" }, out: { type: "string" }, first: { type: "string" }, only: { type: "string" }, go: { type: "boolean", default: false } } });
  const mode = positionals[0];
  if (positionals.length !== 1 || !Object.hasOwn(STEPS, mode ?? "") || !f.user || !f.team || !f.out || ((mode === "private" || mode === "under") && !f.only) || (mode === "messages" && f.only) || (mode !== "off" && f.first) || (f.first && f.only)) {
    console.error("See the top of scripts/session-links.ts for how to run this.");
    process.exit(2);
  }
  const read = (file?: string) => (file ? idsIn(readFileSync(file, "utf-8")) : undefined);
  mkdirSync(f.out, { recursive: true, mode: 0o700 });
  chmodSync(f.out, 0o700);
  const run: Run = (fn, args) => {
    const r = spawnSync(path.join(import.meta.dir, "../run.sh"), [fn, JSON.stringify(args)], { encoding: "utf-8", timeout: 120_000, maxBuffer: 1 << 26 });
    // Its output may quote the arguments, so none of it is shown, except for the one warning it gives, in words of our own.
    if (/not recorded in the access log/.test(r.stderr ?? "")) console.error(`warning: a call of ${fn} was not recorded in the access log`);
    if (r.status !== 0) throw new Error(`${fn} failed (${r.status ?? "timeout"})`);
    return JSON.parse(r.stdout.slice(r.stdout.search(/^[[{]/m)));
  };
  const write = (name: string, lines: object[]) => {
    if (!lines.length) return;
    const file = path.join(f.out!, `session-links-${name}.jsonl`);
    appendFileSync(file, lines.map((l) => JSON.stringify(l) + "\n").join(""), { mode: 0o600 });
    chmodSync(file, 0o600);
  };
  const trying = (ids: string[]) => write(`${mode}-sent`, [{ sent_at: Date.now(), ids }]);
  const keep = (rows: Row[], onlyOpen = false) => {
    for (const [name, lines] of Object.entries(records(mode as Mode, rows))) if (!onlyOpen || name.endsWith("-open")) write(name, lines);
  };
  await sweepLinks({ mode: mode as Mode, user: f.user, team: f.team, go: f.go!, first: read(f.first), only: read(f.only) }, run, trying, keep, (l) => console.log(l)).catch((e) => {
    console.error(`stopped: ${e.message}. Batches sent before this are done and listed in <dir>. One that failed after it was sent may have gone through: its ids end the -sent file, and the audit rows say.`);
    process.exit(1);
  });
}
