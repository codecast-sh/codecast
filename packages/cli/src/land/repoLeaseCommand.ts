// `cast repo lease --repo <owner/name> [--holder <text>] [--team <name|id>] [--run <id>] [--wait <dur>]
// [--token-file <path>] [--park-on <codes>] [--note <text>] [--strict] [--require] -- <cmd...>`: a command run under the repository's
// lease (repoLease.ts), so a merge made outside the Merge station (Union's
// line.ts merge) takes its turn in the same line, across machines. It waits in
// line, runs the command, and releases on the command's exit, or on
// SIGINT/SIGTERM, which it passes to the command (a SIGINT only when the
// command did not already get it from the terminal). A lease lost while the
// command runs is said loudly, and with --strict ends the command. --wait
// bounds the wait in line as the Merge station's own budget does (repoLease.ts
// waitMs): past it the command leaves the line and exits as refused, so a
// station that wraps a merge in it is never killed mid-merge by a long line.
// --token-file keeps the place instead: the token is in the file from the
// moment the command joins the line until its turn comes, so however the wait
// ends (--wait ran out, a signal, a SIGKILL) the next run given the file asks
// again in that place, if it asks while the server keeps it: fifteen minutes,
// or four hours while the --run it names is live. A caller that has no more use
// for the place deletes the file before it stops the wait, and however the
// wait then ends the place is given up. The file goes as the turn
// begins, before the command starts: a run killed under its command leaves
// nothing a second one could start beside it with. One live run has the file
// at a time (placeFile.ts).
// --park-on names the command's exits after which it runs again once it has
// fixed what its turn found (Union's Merge going to Resolve on a conflict with
// main): on one, the lease goes to the next in line and the place the turn was
// granted from is parked in the token file, kept by the server for hours while
// holding up nobody, so the next run comes back to it instead of to the back
// of the line. A command that ends any other way, and a refusal, leave no file.
// A workspace the server will not lease the repository to, or a server with
// no lease, runs the command unleased with one warning, as the Merge station
// merges; --require refuses instead. --note leaves a line on the place (and on
// the lease once granted) that `cast repo leases` shows, so a landing holding
// the turn sees what the landings behind it would land (Union's line.ts batches).

import type { EventEmitter } from "node:events";
import type { Command } from "commander";
import { apiPost, type PublishDeps } from "../castApi.js";
import { loadWorkspaceRoster, matchTeam, unknownTeamMessage } from "../resolveWorkspace.js";
import { commandGroup } from "../commandGroupLookup.js";
import { spawn, whichBin } from "../proc.js";
import { holdPlaceFile, type PlaceFile } from "./placeFile.js";
import { LeaseLineWait, PLACE_KEPT_FOR, holdRepoLease, leaseAccessRefused, leaseHolder, leaseRouteMissing, type LeasePost } from "./repoLease.js";

const SIGNALS = { SIGINT: 2, SIGTERM: 15 } as const;
type Signal = keyof typeof SIGNALS;

/** `cast repo lease`'s exit when the lease could not be taken (--wait ran out, a refusal other than the workspace's
 *  access or a server with no lease, or any refusal with --require): never the command's. */
export const LEASE_REFUSED_EXIT = 75;

/** --park-on's "3,4,9": exit codes 1 to 255 (a command that succeeded has nothing to come back for), or null. */
export function parseExitCodes(text: string): number[] | null {
  const codes = text.split(",").map((c) => c.trim());
  return codes.every((c) => /^\d{1,3}$/.test(c) && Number(c) >= 1 && Number(c) <= 255) ? codes.map(Number) : null;
}

/**
 * Run `cmd` under the lease: the command's exit code, 128 + the signal that ended it, or 127 when it cannot start.
 * `forwardInt`: pass a SIGINT on to the command. By default only without a terminal: the command runs in our process
 * group, and a Ctrl-C at the terminal reaches it already, so a second one would cut short its own handling of the first.
 * `parkOn`: the command's exits after which its place is parked in `tokenFile` rather than given up (--park-on).
 */
export async function runUnderLease(o: { post: LeasePost; repository: string; holder: string; note?: string; cmd: string[]; log: (line: string) => void; teamId?: string; runId?: string; waitMs?: number; tokenFile?: string; parkOn?: number[]; strict?: boolean; require?: boolean; forwardInt?: boolean; signals?: EventEmitter; pollMs?: number; renewMs?: number }): Promise<number> {
  // A command that names no program on PATH can never start: said now, before it waits its turn in the repository's
  // line and holds up every merge behind it (`cast repo lease status` once queued for an hour to run nothing).
  const program = o.cmd[0] ?? "";
  if (!program.includes("/") && !whichBin(program)) {
    o.log(`could not start ${program}: no such program on PATH, so the lease on ${o.repository} was not asked for. \`cast repo lease\` runs a command under the lease: cast repo lease --repo ${o.repository} -- <cmd>`);
    return 127;
  }
  const signals = o.signals ?? process;
  const forwardInt = o.forwardInt ?? !process.stdin.isTTY;
  const waiting = new AbortController();
  const run: { child: ReturnType<typeof spawn> | null; stoppedBy: Signal | null } = { child: null, stoppedBy: null };
  const handlers = (Object.keys(SIGNALS) as Signal[]).map((sig) => [sig, () => {
    run.stoppedBy = sig;
    if (run.child) { if (sig !== "SIGINT" || forwardInt) run.child.kill(sig); }
    else waiting.abort();
  }] as const);
  // A lease lost under the command (this machine slept past it, the server gave it to the next in line) means another
  // merge or deploy may now run beside it: said where the person running it looks, and with --strict the command ends.
  const onLost = (why: string) => {
    o.log(`!! the lease on ${o.repository} was LOST while \`${o.cmd.join(" ")}\` runs (${why}): another merge or deploy may now run beside it${o.strict ? "; ending the command (--strict)" : ""}`);
    if (o.strict) run.child?.kill("SIGTERM");
  };
  for (const [sig, h] of handlers) signals.on(sig, h);
  const stopped = () => 128 + SIGNALS[run.stoppedBy!];
  let unleased = false;
  let place: PlaceFile | null = null;
  // Whether the token was put in the file; ending now keeps the place for the next run while it is still there.
  let onDisk = false;
  const stillKept = () => onDisk && !!place?.standing();
  const stillInLine = () => o.log(`still in line for the lease on ${o.repository}: the place is kept in ${o.tokenFile} for the next run, if it asks within ${PLACE_KEPT_FOR}`);
  const parkedLine = (until: number) => `the lease on ${o.repository} goes to the next in line, and this place is parked in ${o.tokenFile} until ${new Date(until).toISOString().slice(11, 16)} UTC for the next run`;
  try {
    const began = Date.now();
    if (o.tokenFile) {
      place = await holdPlaceFile(o.tokenFile, { log: o.log, signal: waiting.signal, ...(o.waitMs !== undefined ? { waitMs: o.waitMs } : {}), ...(o.pollMs ? { lookMs: o.pollMs } : {}) });
      if (!place) return stopped();
    }
    const kept = place?.kept;
    onDisk = !!kept;
    // The wait for another call to let go of the file came out of the same --wait.
    const waitMs = o.waitMs === undefined ? undefined : Math.max(0, o.waitMs - (Date.now() - began));
    const keep = (token: string) => {
      try {
        if (token !== kept) place!.keep(token);
        return onDisk = true;
      } catch (err) {
        o.log(`the place in line on ${o.repository} cannot be kept in ${o.tokenFile} (${err instanceof Error ? err.message : String(err)}): a run that is stopped loses it`);
        return false;
      }
    };
    const lease = await holdRepoLease(o.post, { repository: o.repository, holder: o.holder, ...(o.note ? { note: o.note } : {}), log: o.log, onLost, signal: waiting.signal, ...(o.teamId ? { teamId: o.teamId } : {}), ...(o.runId ? { runId: o.runId } : {}), ...(waitMs !== undefined ? { waitMs } : {}), ...(place ? { keepPlace: true, onDisk: keep, stillKept: place.standing } : {}), ...(kept ? { token: kept } : {}), ...(o.pollMs ? { pollMs: o.pollMs } : {}), ...(o.renewMs ? { renewMs: o.renewMs } : {}) })
      .catch((err) => {
        if (run.stoppedBy) {
          if (stillKept()) stillInLine();
          return null;
        }
        if (err instanceof LeaseLineWait) { if (stillKept()) stillInLine(); }
        else place?.drop();
        // As the Merge station does: a workspace the server will not lease this repository to, or a server with no
        // lease, has no line to wait in, so the command runs without one (a caller that wraps every merge in it would
        // otherwise stop them all). --require keeps the refusal.
        if (o.require || (!leaseAccessRefused(err, o.repository) && !leaseRouteMissing(err))) throw err;
        o.log(`running without the repository's turn: ${err instanceof Error ? err.message : String(err)}`);
        unleased = true;
        return { release: async () => {}, park: async () => null };
      });
    if (!lease) return stopped();
    try {
      // A signal that came while the lease was being granted stops the command before it starts. The turn goes to the
      // next in line, and a place still in the file is parked, so the next run still comes back to it.
      if (run.stoppedBy) {
        const parked = stillKept() && !unleased ? await lease.park() : null;
        if (parked) o.log(parkedLine(parked.until));
        else place?.drop();
        return stopped();
      }
      place?.drop();
      const code = await new Promise<number>((resolve) => {
        const cannot = (err: unknown) => { o.log(`could not start ${o.cmd[0]}: ${err instanceof Error ? err.message : String(err)}`); resolve(127); };
        let child: ReturnType<typeof spawn>;
        try { child = run.child = spawn(o.cmd[0], o.cmd.slice(1), { stdio: "inherit" }); } catch (err) { return cannot(err); }
        child.on("error", cannot);
        child.on("exit", (code, signal) => resolve(code ?? 128 + (SIGNALS[signal as Signal] ?? 1)));
      });
      // An exit the caller listed: the command runs again once it has fixed what its turn found, so the place its turn
      // was granted from waits in the token file for that run. A stopped command gives its place up. Whatever becomes
      // of the place, the exit stays the command's: its caller routes on it.
      if (place && o.parkOn?.includes(code) && !run.stoppedBy && !unleased) {
        const kept = await lease.park();
        const lost = `the next run joins the line at the back`;
        if (!kept) o.log(`could not park the place in line on ${o.repository}, so it was given up: ${lost}`);
        else {
          try {
            place.keep(kept.token);
            o.log(parkedLine(kept.until));
          } catch (err) {
            o.log(`the place parked on ${o.repository} could not be kept in ${o.tokenFile} (${err instanceof Error ? err.message : String(err)}): ${lost}`);
          }
        }
      }
      return code;
    } finally {
      await lease.release();
    }
  } finally {
    place?.release();
    for (const [sig, h] of handlers) signals.off(sig, h);
  }
}

export function registerRepoCommand(program: Command, deps: PublishDeps): void {
  const repo = program.command("repo").description(commandGroup("repo").description);
  repo.command("lease")
    .description(`Run a command under the repository's lease: wait in line behind every merge and deploy that holds or asked for it, on any machine, run the command, release when it exits. A workspace the server will not lease the repository to runs the command without it, with a warning. Exits with the command's code, or ${LEASE_REFUSED_EXIT} when the lease could not be taken`)
    .requiredOption("--repo <owner/name>", "The repository whose lease to take")
    .option("--holder <text>", "Who holds it, as others waiting read it (default: the command); this machine's name is added")
    .option("--team <name|id>", "The team that takes it, when more than one of yours works on the repository")
    .option("--run <id>", "The flow run the command is a station of: its workspace takes the lease")
    .option("--wait <dur>", `How long to wait in line (90s, 20m, 1h30m): past it, leave the line and exit ${LEASE_REFUSED_EXIT} (default: as long as it takes)`)
    .option("--token-file <path>", `Keep the place in line between runs: the token is here while the command waits, so when --wait runs out (exit ${LEASE_REFUSED_EXIT}) or the wait is stopped or killed, the next run given the file asks again in that place if it asks within ${PLACE_KEPT_FOR}. Delete the file before stopping the wait to give the place up instead. The file goes when the turn comes, and only --park-on leaves one after the command. One live run uses the file at a time: a second waits for the first, and runs nothing if the first got its turn`)
    .option("--park-on <codes>", "Exit codes (3,4,9) after which the command runs again once it has fixed what its turn found (a conflict with main, a red check): the lease goes to the next in line, and the place this turn was granted from is parked in --token-file, held for hours while holding up nobody, for the next run to take back")
    .option("--note <text>", "A line left on this place in line, and on the lease once held, that `cast repo leases` shows (a landing's branch and commit)")
    .option("--strict", "End the command (SIGTERM) if the lease is lost while it runs")
    .option("--require", `Never run the command without the lease: a workspace refused it, or a server with none, exits ${LEASE_REFUSED_EXIT} too`)
    .argument("<cmd...>", "The command, after --")
    .action(async (cmd: string[], opts: { repo: string; holder?: string; team?: string; run?: string; wait?: string; tokenFile?: string; parkOn?: string; note?: string; strict?: boolean; require?: boolean }) => {
      const post: LeasePost = (p, body) => apiPost(deps, p, body, { exitOnError: false });
      let waitMs: number | undefined;
      if (opts.wait !== undefined) {
        const { parseDeadline } = await import("../workflow/ciStation.js");
        const ms = parseDeadline(opts.wait);
        if (ms === null) { console.error(`--wait ${JSON.stringify(opts.wait)} is not a duration: use 90s, 20m, 2h or 1h30m`); process.exit(2); }
        waitMs = ms;
      }
      const parkOn = opts.parkOn === undefined ? undefined : parseExitCodes(opts.parkOn);
      if (parkOn === null) { console.error(`--park-on ${JSON.stringify(opts.parkOn)} is not a list of exit codes from 1 to 255: use 3,4,9`); process.exit(2); }
      if (parkOn && !opts.tokenFile) { console.error("--park-on needs --token-file, where the parked place is kept for the next run"); process.exit(2); }
      try {
        let teamId: string | undefined;
        if (opts.team) {
          const roster = await loadWorkspaceRoster(() => apiPost(deps, "/cli/teams", {}, { read: true }));
          const hit = matchTeam(roster, opts.team);
          if (!hit) throw new Error(unknownTeamMessage(roster, opts.team));
          teamId = hit._id;
        }
        process.exit(await runUnderLease({ post, repository: opts.repo, holder: leaseHolder(opts.holder ?? `\`${cmd.join(" ")}\``), ...(opts.note ? { note: opts.note } : {}), cmd, log: (l) => console.error(l), teamId, runId: opts.run, waitMs, ...(opts.tokenFile ? { tokenFile: opts.tokenFile } : {}), ...(parkOn ? { parkOn } : {}), strict: !!opts.strict, require: !!opts.require }));
      } catch (err) {
        console.error(`could not take the lease on ${opts.repo}: ${err instanceof Error ? err.message : String(err)}`);
        process.exit(LEASE_REFUSED_EXIT);
      }
    });
  repo.command("leases")
    .description("A repository's recent lease grants, newest first: who held it, for which run, how long each waited in line and held it, and who holds and waits now")
    .argument("[repository]", "The repository (owner/name; default: this checkout's)")
    .option("--team <name|id>", "The team that reads it, when more than one of yours works on the repository")
    .option("-n, --limit <n>", "How many grants (most 200)", "30")
    .option("--json", "Print the answer as JSON")
    .action(async (named: string | undefined, opts: { team?: string; limit: string; json?: boolean }) => {
      const repository = named ?? (await import("../prCommand.js")).readLocalGitContext().repository;
      if (!repository) { console.error("Name the repository (cast repo leases owner/name): this folder is not a checkout of a GitHub one"); process.exit(2); }
      let teamId: string | undefined;
      if (opts.team) {
        const roster = await loadWorkspaceRoster(() => apiPost(deps, "/cli/teams", {}, { read: true }));
        const hit = matchTeam(roster, opts.team);
        if (!hit) { console.error(unknownTeamMessage(roster, opts.team)); process.exit(1); }
        teamId = hit._id;
      }
      const r = await apiPost(deps, "/cli/repo-lease/history", { repository, limit: Number(opts.limit) || 30, ...(teamId ? { team_id: teamId } : {}) }, { read: true });
      if (opts.json) { console.log(JSON.stringify(r, null, 2)); return; }
      console.log(leaseHistoryText(r));
    });
}

const span = (ms: number) => ms < 60_000 ? `${Math.round(ms / 1000)}s` : ms < 3_600_000 ? `${Math.round(ms / 60_000)}m` : `${(ms / 3_600_000).toFixed(1)}h`;

/** `cast repo leases` in words: who holds, waits and has parked a place now, then each grant with its wait and hold. */
export function leaseHistoryText(r: { repository: string; holder: { holder: string; since: number; note?: string } | null; waiting: Array<{ holder: string; since: number; note?: string }>; parked?: Array<{ holder: string; since: number; until: number; note?: string }>; grants: Array<{ holder: string; run_id: string | null; granted_at: number; waited_ms: number; held_ms: number; end: string | null }> }, now = Date.now()): string {
  const parked = r.parked ?? [];
  const lines = [`${r.repository}: ${r.holder ? `held by ${r.holder.holder} for ${span(now - r.holder.since)}` : "free"}, ${r.waiting.length} waiting${parked.length ? `, ${parked.length} parked` : ""}`];
  const noted = (note?: string) => (note ? `\n           ${note}` : "");
  if (r.holder?.note) lines.push(`  ${r.holder.note}`);
  for (const w of r.waiting) lines.push(`  waiting ${span(now - w.since)}  ${w.holder}${noted(w.note)}`);
  for (const p of parked) lines.push(`  parked  ${span(now - p.since)}  ${p.holder}, its place kept until ${new Date(p.until).toISOString().slice(11, 16)} UTC${noted(p.note)}`);
  if (!r.grants.length) return [...lines, "no grants recorded yet"].join("\n");
  lines.push("", "granted (UTC)      waited  held   end       holder");
  for (const g of r.grants) {
    const at = new Date(g.granted_at).toISOString().slice(5, 16).replace("T", " ");
    lines.push(`${at.padEnd(18)} ${span(g.waited_ms).padEnd(7)} ${span(g.held_ms).padEnd(6)} ${(g.end ?? "holding").padEnd(9)} ${g.holder}${g.run_id ? ` (run ${g.run_id})` : ""}`);
  }
  const done = r.grants.filter((g) => g.end);
  if (done.length) {
    const mean = (xs: number[]) => xs.reduce((a, b) => a + b, 0) / xs.length;
    lines.push("", `${done.length} ended: mean wait ${span(mean(done.map((g) => g.waited_ms)))}, mean hold ${span(mean(done.map((g) => g.held_ms)))}`);
  }
  return lines.join("\n");
}
