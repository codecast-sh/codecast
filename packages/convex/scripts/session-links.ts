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
//   -open   each session `messages`, `private` or `under` met on which a link
//           opens at the end of the run, and who made it. It is read from the
//           links themselves once the run is over, however it ends, so after a
//           dry run it is today's state. If that read fails, the screen says
//           INCOMPLETE. Of a session outside the person and team nothing is
//           told but the reason in -left.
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
type Open = { id: string; link_on: boolean; links_on: number; others_on: number; by: string[] };
type Row = { id: string; result: string; at?: number; on_profile?: boolean; links?: number; link_on?: boolean; running?: boolean };

/** Full session ids in a text, each once, in order. */
export const idsIn = (text: string): string[] => [...new Set(text.match(/\bjx7[0-9a-z]{29}\b/g) ?? [])];

/** What each file in <dir> gets for these answers (the header says what each is for). */
export const records = (mode: Mode, rows: Row[]): Record<string, object[]> => ({
  [mode]: rows.filter((r) => r.result === "done").map((r) => ({ id: r.id, at: r.at })),
  [`${mode}-would`]: rows.filter((r) => r.result === "would").map((r) => ({ id: r.id })),
  [`${mode}-left`]: rows.filter((r) => !/^(done|would|already_)/.test(r.result)).map((r) => ({ id: r.id, why: r.result })),
});

export async function sweepLinks(o: Opts, run: Run, trying: (ids: string[]) => void, keep: (rows: Row[]) => void, keepOpen: (rows: Open[]) => void, say: (line: string) => void, pause = PAUSE_MS): Promise<Record<string, number>> {
  const scope = { user_id: o.user, team_id: o.team };
  const { find, write, batch: BATCH } = STEPS[o.mode];
  let ids = o.only ?? [];
  const total: Record<string, number> = { sessions: ids.length };
  const add = (k: string, n = 1) => (total[k] = (total[k] ?? 0) + n);
  // Every session this run asks about or writes, noted before the call, so a lost answer loses none.
  const met = new Set<string>();
  const ask = async (fn: string, ids: string[], more = {}): Promise<Row[]> => {
    for (const id of ids) met.add(id);
    return run(`sessionLinkSweep:${fn}`, { ...scope, ...more, ids });
  };
  const look = (ids: string[]) => ask("look", ids, { step: write });
  const tell = (rows: Row[]) => {
    keep(rows);
    for (const r of rows) {
      add(r.result);
      if (r.on_profile) add("on_public_profile");
      if (r.links) add("message_links", r.links);
      if (r.running) add("agent_at_work_now");
    }
  };
  /** What opens now on every session this run met, read once the run is over. The only source for what is still open. */
  const tellOpen = async () => {
    const ids = [...met], people = new Set<string>();
    let asked = 0;
    try {
      for (; asked < ids.length; asked += BATCH) {
        const rows: Open[] = await run("sessionLinkSweep:stillOpen", { ...scope, ids: ids.slice(asked, asked + BATCH) });
        keepOpen(rows);
        for (const r of rows) {
          if (r.link_on) add("own_link_still_on");
          if (r.links_on) add("message_links_still_on", r.links_on);
          if (r.others_on) add("other_peoples_message_links_still_on", r.others_on);
          for (const person of r.by) people.add(person);
        }
        if (people.size) total.other_people = people.size;
      }
    } catch (e) {
      say(`INCOMPLETE: what is still open was read for ${asked} of ${ids.length} sessions only`);
      throw e;
    }
  };

  const work = async () => {
    if (find && !o.only) {
      const seen = new Set<string>(), found: string[] = [];
      for (let cursor: string | null = null, page; ; cursor = page.cursor) {
        page = await run(`sessionLinkSweep:${find}`, { ...scope, cursor });
        // A session can come back on a later page.
        const fresh = <T,>(list: T[], id: (x: T) => string) => list.filter((x) => !seen.has(id(x)) && seen.add(id(x)));
        const ids = fresh<string>(page.ids, (id) => id);
        found.push(...ids);
        for (const id of ids) met.add(id);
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
        for (const id of level) seen.add(id), met.add(id), found.push(id);
        total.sessions = found.length;
      }
      say(`went down from ${from.length} of the ${ids.length} named sessions, found ${found.length} under them`);
      ids = found;
    }
    // Nothing is made private while one of these sessions can still be opened by its own link.
    if (write === "makePrivate" && o.go) {
      let on = 0;
      for (let i = 0; i < ids.length; i += BATCH) on += (await look(ids.slice(i, i + BATCH))).filter((r) => r.result === "would" && r.link_on).length;
      if (on) throw new Error(`nothing changed, ${on} of these sessions still have their own link on: run off first`);
    }
    for (let i = 0; i < ids.length; i += BATCH) {
      const batch = ids.slice(i, i + BATCH);
      if (o.go) trying(batch);
      tell(await (o.go ? ask(write, batch) : look(batch)));
      if (o.go && i + BATCH < ids.length) await new Promise((r) => setTimeout(r, pause));
      if ((i / BATCH) % 10 === 9) say(`${Math.min(i + BATCH, ids.length)} of ${ids.length}: ${JSON.stringify(total)}`);
    }
  };
  let failed: unknown;
  try {
    await work();
  } catch (e) {
    failed = e;
  }
  // However a run ends. The step for the sessions' own links speaks of those alone.
  if (o.mode !== "off") await tellOpen().catch((e) => (failed ??= e));
  say(`${failed ? "stopped, up to here" : o.go ? "finished" : "dry run, nothing changed"}: ${JSON.stringify(total)}`);
  if (failed) throw failed;
  return total;
}

/** A function of prod's, through run.sh, which records the call in the access log. */
export const convexRun: Run = (fn, args) => {
  const r = spawnSync(path.join(import.meta.dir, "../run.sh"), [fn, JSON.stringify(args)], { encoding: "utf-8", timeout: 120_000, maxBuffer: 1 << 26 });
  // Its output may quote the arguments, so none of it is shown, except for the one warning it gives, in words of our own.
  if (/not recorded in the access log/.test(r.stderr ?? "")) console.error(`warning: a call of ${fn} was not recorded in the access log`);
  if (r.status !== 0) throw new Error(`${fn} failed (${r.status ?? "timeout"})`);
  return JSON.parse(r.stdout.slice(r.stdout.search(/^[[{]/m)));
};

/** Appends lines to files in <dir>, which only its owner can read. */
export function privateFiles(dir: string): (name: string, lines: object[]) => void {
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  chmodSync(dir, 0o700);
  return (name, lines) => {
    if (!lines.length) return;
    const file = path.join(dir, name);
    appendFileSync(file, lines.map((l) => JSON.stringify(l) + "\n").join(""), { mode: 0o600 });
    chmodSync(file, 0o600);
  };
}

if (import.meta.main) {
  const { positionals, values: f } = parseArgs({ allowPositionals: true, options: { user: { type: "string" }, team: { type: "string" }, out: { type: "string" }, first: { type: "string" }, only: { type: "string" }, go: { type: "boolean", default: false } } });
  const mode = positionals[0];
  if (positionals.length !== 1 || !Object.hasOwn(STEPS, mode ?? "") || !f.user || !f.team || !f.out || ((mode === "private" || mode === "under") && !f.only) || (mode === "messages" && f.only) || (mode !== "off" && f.first) || (f.first && f.only)) {
    console.error("See the top of scripts/session-links.ts for how to run this.");
    process.exit(2);
  }
  const read = (file?: string) => (file ? idsIn(readFileSync(file, "utf-8")) : undefined);
  const file = privateFiles(f.out);
  const write = (name: string, lines: object[]) => file(`session-links-${name}.jsonl`, lines);
  const trying = (ids: string[]) => write(`${mode}-sent`, [{ sent_at: Date.now(), ids }]);
  const keepOpen = (rows: Open[]) => write(`${mode}-open`, rows);
  const keep = (rows: Row[]) => {
    for (const [name, lines] of Object.entries(records(mode as Mode, rows))) write(name, lines);
  };
  await sweepLinks({ mode: mode as Mode, user: f.user, team: f.team, go: f.go!, first: read(f.first), only: read(f.only) }, convexRun, trying, keep, keepOpen, (l) => console.log(l)).catch((e) => {
    console.error(`stopped: ${e.message}. Batches sent before this are done and listed in <dir>. One that failed after it was sent may have gone through: its ids end the -sent file, and the audit rows say.`);
    process.exit(1);
  });
}
