// Which server a command acts for: what it names, and whether the server that sent it owns that.
//
// A command carries the things it acts on: the session and conversation it is
// about, a parent session it forks from, a folder it reads, writes or runs in,
// a tmux pane it streams or types into. Every one of them has an owner (the
// ledger for a session or conversation, the folder rules for a folder, the
// session a pane runs for a pane), and a command is run only for the server
// that owns everything it names. One that names something another server owns
// is refused, and so is one that names a folder or pane this machine cannot
// attribute while the rules or the ledger cannot be read.
//
// Which argument is what is listed per command below. A guard test reads the
// daemon's command switch and requires every command to be listed, so a new
// command cannot name a folder or a session without saying so here.

import * as fs from "node:fs";
import * as path from "node:path";
import { folderOnThisMachine } from "@codecast/shared/team/folderLists";
import { takeServerFlag } from "./choose.js";
import type { ServerLedger } from "./ledger.js";
import { DEFAULT_SERVER, canonicalFolder, folderIsRuled, resolveServerForFolder, type ServerRule } from "./rules.js";

export type CommandLike = { command: string; args?: string };

/** The commands that begin a session, whose folder decides the server. */
export const STARTS = new Set(["start_session", "resume_session", "fork_session"]);

type Spec = {
  /** The command's own session and conversation. Pinned, they decide who may run it. */
  own?: readonly string[];
  /** Other sessions and conversations it acts on or reads (a fork's parent, a fleet): none may belong to another server. */
  other?: readonly string[];
  /** Records keyed by conversation id with ids as values: both are named. */
  keyed?: readonly string[];
  /** Folders it reads, writes or runs in: always checked against the rules. */
  folders?: readonly string[];
  /** The folder a session is placed in (a start, a resume, a backend switch): the rules place a new session, and a session already placed stays in the folder it was placed in. */
  place?: readonly string[];
  /** Files it reads that its argument names as `<file>` or `<file>#<heading>`, relative to home: each is a folder it reads, checked as the file the handler opens. */
  files?: readonly string[];
  /** A `cast` argv it runs: its `--server` is the sender's or none, and each token that is a path on this machine is a folder it reads or writes (the folders entry names the cwd it runs in). */
  argv?: readonly string[];
  /** tmux panes it streams or types into. */
  panes?: readonly string[];
  /** A string that is a session id when the ledger knows it, else a tmux session name. */
  either?: readonly string[];
  /** Reads the folder its own session lives in (its transcript's cwd): checked against the rules when the session is not pinned, whatever folder the command places it in (a lane cannot resume an unpinned session out of a default folder and pin it to itself). */
  recorded?: true;
};

const OWN = ["conversation_id", "session_id"] as const;
const NOTHING: Spec = {};
const OWNED: Spec = { own: OWN };

/** Every command the daemon runs, and what its arguments name. */
export const COMMAND_ARGS: Record<string, Spec> = {
  status: NOTHING, version: NOTHING, get_terminal_endpoint: NOTHING, restart: NOTHING, force_update: NOTHING, reinstall: NOTHING, desktop_update: NOTHING,
  apply_snippet: NOTHING, set_provider_key: NOTHING, cloud_agent_login: NOTHING, agent_tool_setup: NOTHING, cloud_host_action: NOTHING, start_login: NOTHING,
  rehearse_moves: NOTHING, migrate_sessions: NOTHING, team_host_member: NOTHING, run_workflow: NOTHING,
  vault_capture_signin: NOTHING, vault_check_signin: NOTHING,
  // Lists directory names under a path (or folders by name) for the person's own picker. Its path is not checked against the
  // server rules on purpose: a refusal names the folder, and the refusal is logged and reported, which this command never does with one.
  browse_folders: NOTHING,
  // Publishes an item looked up by name in this machine's own folders, or the section of the file `instructions` names.
  cap_publish: { files: ["instructions"] },
  // Carries this laptop's browser login into a cloud host for one conversation.
  cloud_browser_sync: { other: ["conversation_id"] },
  // Cross-device peer browser link & command execution for one conversation.
  peer_browser_link: { other: ["conversation_id"] },
  peer_browser_exec: { other: ["conversation_id"] },
  stream_pane: { panes: ["target"] },
  // `key` is a session id or a tmux name, but `tmux_session` is what the stream reads: with a session_uuid the relay streams by that uuid (watchRelay), so the key's tmux name is never looked up and needs no pane check.
  stream_browser: { other: ["session_uuid"], panes: ["tmux_session"], either: ["key"] },
  export_folder: { folders: ["path"] },
  export_session: { own: OWN, recorded: true },
  start_session: { own: OWN, place: ["project_path"], recorded: true },
  resume_session: { own: OWN, other: ["parent_session_id"], place: ["project_path"], recorded: true },
  fork_session: { own: OWN, other: ["parent_session_id"], place: ["project_path"], recorded: true },
  escape: OWNED, rewind: OWNED, send_keys: OWNED, set_permission_mode: OWNED, kill_session: OWNED, retire_on_live: OWNED, hibernate_session: OWNED,
  quiesce_session: OWNED, release_session: OWNED, rewind_files: OWNED, move_to_device: OWNED, cloud_spawn: OWNED, cloud_agent_action: OWNED,
  switch_claude_backend: { own: OWN, place: ["project_path"], recorded: true },
  cloud_live_sync: { own: OWN, folders: ["local_root"] },
  merge_back: { own: OWN, folders: ["worktree_path", "target_path"] },
  switch_account: { other: ["conversation_ids", "follow_ids"], keyed: ["session_ids", "client_ids"] },
  config_list: { folders: ["project_paths"] }, config_read: { folders: ["file_path"] }, config_write: { folders: ["file_path"] }, config_delete: { folders: ["file_path"] },
  config_create: { folders: ["dir_path"] },
  line_profile_edit: { folders: ["root"] }, line_graph_edit: { folders: ["root"] }, line_try: { folders: ["root"] }, line_deploy: { folders: ["root"] },
  line_fixloop: { folders: ["roots"] }, line_trial_reask: { folders: ["project_path"] }, run_reask: { folders: ["project_path"] },
  run_cast: { folders: ["cwd"], argv: ["argv"] }, org_template_bind: { folders: ["dir"] },
};

/** A command this daemon does not list (a newer server's): read by what its arguments are called. */
function guess(args: Record<string, unknown>): Spec {
  const keys = Object.keys(args);
  return {
    own: keys.filter((k) => k === "conversation_id" || k === "session_id"),
    other: keys.filter((k) => /(?:^|_)(?:session|conversation|follow)_ids?$/.test(k) && k !== "conversation_id" && k !== "session_id"),
    folders: keys.filter((k) => /(?:^|_)(?:path|paths|cwd|root|roots|dir|root_dir)$/.test(k)),
    panes: keys.filter((k) => k === "target" || k === "tmux_session"),
  };
}

function argsOf(cmd: CommandLike): Record<string, unknown> {
  try {
    const parsed = cmd.args ? JSON.parse(cmd.args) : {};
    return parsed && typeof parsed === "object" && !Array.isArray(parsed) ? (parsed as Record<string, unknown>) : {};
  } catch {
    return {};
  }
}

const strings = (v: unknown): string[] => (typeof v === "string" && v ? [v] : Array.isArray(v) ? v.filter((x): x is string => typeof x === "string" && x.length > 0) : []);

const pick = (args: Record<string, unknown>, keys: readonly string[] | undefined): string[] => (keys ?? []).flatMap((k) => strings(args[k]));

/** The conversation and session ids a command's own arguments name, which the sender is bound to once it runs the command. */
export function ownIds(cmd: CommandLike): { conversation?: string; session?: string } {
  const args = argsOf(cmd);
  const conversation = typeof args.conversation_id === "string" && args.conversation_id ? args.conversation_id : undefined;
  const session = typeof args.session_id === "string" && args.session_id ? args.session_id : undefined;
  return { conversation, session };
}

/** The values every `--server` and `--server=` in a `cast` argv gives, wherever it stands (a missing value is ""). */
export function argvServers(argv: readonly string[]): string[] {
  return argv.flatMap((t, i) => (t === "--server" ? [argv[i + 1] ?? ""] : t.startsWith("--server=") ? [t.slice("--server=".length)] : []));
}

/** The file a `<file>#<heading>` argument opens: the part before the last `#`, relative to home, as kitPublish's readInstructionSection resolves it. */
export function homeFile(spec: string, home: string): string {
  const hash = spec.lastIndexOf("#");
  return path.resolve(home, hash > 0 ? spec.slice(0, hash) : spec);
}

/**
 * The values a `cast` argv token may name a path by: the token, what follows `=`, what a short flag has glued
 * to it (`-C/dir`, as commander reads it) and the file an `@file` argument reads (flowEdit's argText).
 */
function pathValues(token: string): string[] {
  const eq = token.startsWith("-") ? token.indexOf("=") : -1;
  const values = [eq >= 0 ? token.slice(eq + 1) : token];
  if (/^-[A-Za-z]./.test(token)) values.push(token.slice(2));
  if (token.startsWith("@")) values.push(token.slice(1));
  return values.filter((v) => v && (eq >= 0 || !v.startsWith("-")));
}

/** The tokens of a `cast` argv that name something on this machine (a path, `--flag=path`, `-Cpath` or `@path`), relative to `cwd` and with ~ for home, as the child resolves them. */
export function argvPaths(argv: readonly string[], cwd: string | undefined, home: string): string[] {
  const found = new Set<string>();
  for (const value of argv.flatMap(pathValues)) {
    const abs = path.resolve(cwd && fs.existsSync(cwd) ? cwd : process.cwd(), value === "~" ? home : value.startsWith("~/") ? path.join(home, value.slice(2)) : value);
    try { if (fs.existsSync(abs)) found.add(abs); } catch { /* unreadable: not a path it can read either */ }
  }
  return [...found];
}

/** What a command names, by kind. `lookup` is what `either` leaves for tmux to say: the values that attribute nothing else about the command. */
export type Named = { own: string[]; ids: string[]; folders: string[]; files: string[]; places: string[]; panes: string[]; either: string[]; lookup: string[] };

/** The prefix a simulator's browser key carries before the session id it belongs to. */
const SIM_KEY = "sim:";

export function namedBy(cmd: CommandLike): Named {
  const args = argsOf(cmd);
  const spec = COMMAND_ARGS[cmd.command] ?? guess(args);
  const own = pick(args, spec.own);
  const keyed = (spec.keyed ?? []).flatMap((k) => {
    const v = args[k];
    return v && typeof v === "object" && !Array.isArray(v) ? [...Object.keys(v), ...Object.values(v).flatMap(strings)] : [];
  });
  const folders = pick(args, spec.folders);
  const places = pick(args, spec.place);
  if (STARTS.has(cmd.command) && places.length === 0) places.push("");
  const panes = pick(args, spec.panes);
  const other = pick(args, spec.other);
  // A key that is "sim:<session id>" names that session. Any other is a session id or a tmux session name, said by tmux only when nothing else in the command already names the session.
  const sim = pick(args, spec.either).filter((v) => v.startsWith(SIM_KEY)).map((v) => v.slice(SIM_KEY.length));
  const either = pick(args, spec.either).filter((v) => !v.startsWith(SIM_KEY));
  const lookup = panes.length > 0 || other.length > 0 ? [] : either;
  return { own, ids: [...own, ...other, ...keyed, ...sim, ...either], folders, files: pick(args, spec.files), places, panes, either, lookup };
}

/** What a tmux pane is running, as tmux says: the session and conversation stamped on it and the folder it is in. */
export type PaneFacts = { sessionId?: string; conversationId?: string; folder?: string };

/** Whether a command's own session's recorded folder matters to it (`recordedFolders`, place.ts). */
export function readsRecorded(cmd: CommandLike): boolean {
  const spec = COMMAND_ARGS[cmd.command];
  return spec !== undefined && (spec.place !== undefined || spec.recorded === true);
}

/** The pane targets a command names that the ledger does not already resolve, for the caller to look up before asking `attribution`. */
export function paneTargets(cmd: CommandLike, ledger: Pick<ServerLedger, "serverOf">): string[] {
  const named = namedBy(cmd);
  return [...named.panes, ...named.lookup.filter((v) => ledger.serverOf(v) === undefined)];
}

export type AttributionContext = {
  ledger: Pick<ServerLedger, "serverOf">;
  rules: readonly ServerRule[];
  /** The stored servers cannot take effect: every folder a rule covers is held back. */
  held: boolean;
  /** Which server owns what is not known (an unreadable servers.json or ledger): everything not pinned is held back. */
  heldAll: boolean;
  /** What is stopping them, for the message. */
  problem: string | undefined;
  /** Where a start with no folder runs. */
  home: string;
  /** What `paneTargets` asked tmux, by target: every pane the target can name, none when tmux could not say. */
  panes?: ReadonlyMap<string, readonly PaneFacts[]>;
  /** The folders the command's own session or conversation is recorded in (`recordedFolders`, place.ts): a stored one, or its transcript's cwd. */
  recorded?: readonly string[];
};

const who = (server: string): string => (server === DEFAULT_SERVER ? "the default server" : `server ${server}`);

/** Whether `a` and `b` are the same folder on this machine: as written, or `a` moved under this home (another machine's /Users/x). */
export function sameFolder(a: string, b: string, home: string): boolean {
  const target = canonicalFolder(b);
  return canonicalFolder(a) === target || canonicalFolder(folderOnThisMachine(a, home)) === target;
}

/** Why `server` may not act on a folder, or null when it may. The folder is checked as written and where this machine puts it (another machine's /Users/x/app is home/app here). */
function folderRefusal(ctx: AttributionContext, server: string, folder: string, cmd: CommandLike): string | null {
  const here = folderOnThisMachine(folder, ctx.home);
  for (const form of here === folder ? [folder] : [folder, here]) {
    const why = formRefusal(ctx, server, form, cmd);
    if (why) return why;
  }
  return null;
}

function formRefusal(ctx: AttributionContext, server: string, folder: string, cmd: CommandLike): string | null {
  const start = STARTS.has(cmd.command);
  if (ctx.heldAll) return `${ctx.problem}, so ${folder} cannot be matched to a server and ${start ? "no session starts there" : `${cmd.command} waits`} until it is fixed: cast server ls`;
  const ruled = resolveServerForFolder(ctx.rules, folder);
  if (ruled === server && ctx.held && folderIsRuled(ctx.rules, folder)) return `${folder} is under a server rule, and the server rules cannot be applied (${ctx.problem}): cast server ls`;
  if (ruled === server) return null;
  return start
    ? `${folder} is set to ${who(ruled)}, so ${who(server)} cannot start a session there. Set it with: cast server rule add ${folder} ${server}`
    : `${folder} is set to ${who(ruled)}, so ${who(server)} cannot run ${cmd.command} there`;
}

/** Why a session that already runs in `cwd` may not be placed in `folder` for `server` (a resume or switch in another folder than it lives in), or null. */
export function placementRefusal(ctx: AttributionContext, server: string, folder: string, cmd: CommandLike): string | null {
  return ctx.recorded?.some((r) => sameFolder(r, folder, ctx.home)) ? null : folderRefusal(ctx, server, folder, cmd);
}

/** Why a `cast` argv may not run for `server`: it talks to another server, runs `decide` or `server`, or names a file or folder under a rule that gives it to another. */
function castRefusal(ctx: AttributionContext, server: string, cmd: CommandLike, argv: readonly string[], cwd: string | undefined): string | null {
  for (const named of argvServers(argv)) {
    if (named !== server) return `${cmd.command} runs for ${who(server)}, so --server ${named} is not taken: the command would talk to a server that did not send it`;
  }
  // A `--` after the flags ends them, and the first word past it is the subcommand as well (the daemon's own guard reads it the same way).
  const sub = takeServerFlag(["", "", ...argv]).command ?? argv.find((a, i) => !a.startsWith("-") && argv[i - 1] !== "--server");
  if (sub === "decide" || sub === "server") return `${cmd.command} does not run cast ${sub}`;
  for (const target of argvPaths(argv, cwd, ctx.home)) {
    const why = folderRefusal(ctx, server, target, cmd);
    if (why) return why;
  }
  return null;
}

/**
 * Why `server` may not run `cmd`, or null when it may. A session or
 * conversation another server owns, a parent session another server owns, a
 * folder another server's rule owns and a pane running another server's session
 * each refuse it. A folder a command reads or writes is always checked, as
 * written and where this machine puts it. The folder a session is placed in is
 * decided by the rules for a session not pinned yet; a pinned one keeps only
 * the folder it was placed in (stored with its pin, or its transcript's cwd), and
 * a start that names no folder is placed in home.
 */
export function attributionRefusal(ctx: AttributionContext, server: string, cmd: CommandLike): string | null {
  const named = namedBy(cmd);
  const castArgv = COMMAND_ARGS[cmd.command]?.argv;
  if (castArgv) {
    const args = argsOf(cmd);
    const why = castRefusal(ctx, server, cmd, pick(args, castArgv), typeof args.cwd === "string" ? args.cwd : undefined);
    if (why) return why;
  }
  for (const id of named.ids) {
    const owner = ctx.ledger.serverOf(id);
    if (owner && owner !== server) return `session ${id.slice(0, 12)} syncs to ${who(owner)}, not ${server}: one session, one server`;
    if (!owner && ctx.heldAll && !STARTS.has(cmd.command) && !named.either.includes(id)) return `${ctx.problem}, so which server ${id.slice(0, 12)} belongs to is unknown and ${cmd.command} waits until it is fixed: cast server ls`;
  }
  // A folder a command reads or writes is always the server's to name. The one a session is placed in is
  // only decided by the rules for a session not placed yet: a pinned session keeps the folder it was placed in.
  const decided = named.own.some((id) => ctx.ledger.serverOf(id) === server);
  for (const folder of [...named.folders, ...named.files.map((f) => homeFile(f, ctx.home))]) {
    const why = folderRefusal(ctx, server, folder, cmd);
    if (why) return why;
  }
  for (const folder of named.places) {
    const why = decided ? placementRefusal(ctx, server, folder || ctx.home, cmd) : folderRefusal(ctx, server, folder || ctx.home, cmd);
    if (why) return why;
  }
  if (COMMAND_ARGS[cmd.command]?.recorded && !decided) {
    for (const folder of ctx.recorded ?? []) {
      const why = folderRefusal(ctx, server, folder, cmd);
      if (why) return why;
    }
  }
  for (const target of [...named.panes, ...named.lookup.filter((v) => ctx.ledger.serverOf(v) === undefined)]) {
    const found = ctx.panes?.get(target);
    if (!found || found.length === 0) return `pane ${target} cannot be matched to a session on this machine, so ${cmd.command} is not run for ${who(server)}: it could be a session of another server`;
    for (const facts of found) {
      const owner = (facts.sessionId ? ctx.ledger.serverOf(facts.sessionId) : undefined) ?? (facts.conversationId ? ctx.ledger.serverOf(facts.conversationId) : undefined);
      if (owner && owner !== server) return `pane ${target} runs a session that syncs to ${who(owner)}, not ${server}: one session, one server`;
      if (!owner && facts.folder) {
        const why = folderRefusal(ctx, server, facts.folder, cmd);
        if (why) return why;
      }
    }
  }
  return null;
}
