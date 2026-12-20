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

import type { ServerLedger } from "./ledger.js";
import { DEFAULT_SERVER, folderIsRuled, resolveServerForFolder, type ServerRule } from "./rules.js";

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
  /** Folders it reads, writes or runs in. */
  folders?: readonly string[];
  /** tmux panes it streams or types into. */
  panes?: readonly string[];
  /** A string that is a session id when the ledger knows it, else a tmux session name. */
  either?: readonly string[];
};

const OWN = ["conversation_id", "session_id"] as const;
const NOTHING: Spec = {};
const OWNED: Spec = { own: OWN };

/** Every command the daemon runs, and what its arguments name. */
export const COMMAND_ARGS: Record<string, Spec> = {
  status: NOTHING, version: NOTHING, get_terminal_endpoint: NOTHING, restart: NOTHING, force_update: NOTHING, reinstall: NOTHING, desktop_update: NOTHING,
  apply_snippet: NOTHING, set_provider_key: NOTHING, cloud_agent_login: NOTHING, agent_tool_setup: NOTHING, cloud_host_action: NOTHING, start_login: NOTHING,
  rehearse_moves: NOTHING, migrate_sessions: NOTHING, team_host_member: NOTHING, cap_publish: NOTHING, run_workflow: NOTHING, cloud_browser_sync: NOTHING,
  vault_capture_signin: NOTHING, vault_check_signin: NOTHING,
  stream_pane: { panes: ["target"] },
  stream_browser: { other: ["session_uuid"], panes: ["tmux_session"], either: ["key"] },
  export_folder: { folders: ["path"] },
  export_session: OWNED,
  start_session: { own: OWN, folders: ["project_path"] },
  resume_session: { own: OWN, other: ["parent_session_id"], folders: ["project_path"] },
  fork_session: { own: OWN, other: ["parent_session_id"], folders: ["project_path"] },
  escape: OWNED, rewind: OWNED, send_keys: OWNED, set_permission_mode: OWNED, kill_session: OWNED, retire_on_live: OWNED, hibernate_session: OWNED,
  quiesce_session: OWNED, release_session: OWNED, rewind_files: OWNED, move_to_device: OWNED, cloud_spawn: OWNED, cloud_agent_action: OWNED,
  switch_claude_backend: { own: OWN, folders: ["project_path"] },
  cloud_live_sync: { own: OWN, folders: ["local_root"] },
  merge_back: { own: OWN, folders: ["worktree_path", "target_path"] },
  switch_account: { other: ["conversation_ids", "follow_ids"], keyed: ["session_ids", "client_ids"] },
  config_list: { folders: ["project_paths"] }, config_read: { folders: ["file_path"] }, config_write: { folders: ["file_path"] }, config_delete: { folders: ["file_path"] },
  config_create: { folders: ["dir_path"] },
  line_profile_edit: { folders: ["root"] }, line_graph_edit: { folders: ["root"] }, line_try: { folders: ["root"] }, line_deploy: { folders: ["root"] },
  line_fixloop: { folders: ["roots"] }, line_trial_reask: { folders: ["project_path"] }, run_reask: { folders: ["project_path"] },
  run_cast: { folders: ["cwd"] }, org_template_bind: { folders: ["dir"] },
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

/** What a command names, by kind. */
export type Named = { own: string[]; ids: string[]; folders: string[]; panes: string[]; either: string[] };

export function namedBy(cmd: CommandLike): Named {
  const args = argsOf(cmd);
  const spec = COMMAND_ARGS[cmd.command] ?? guess(args);
  const own = pick(args, spec.own);
  const keyed = (spec.keyed ?? []).flatMap((k) => {
    const v = args[k];
    return v && typeof v === "object" && !Array.isArray(v) ? [...Object.keys(v), ...Object.values(v).flatMap(strings)] : [];
  });
  const folders = pick(args, spec.folders);
  if (STARTS.has(cmd.command) && folders.length === 0) folders.push("");
  const either = pick(args, spec.either);
  return { own, ids: [...own, ...pick(args, spec.other), ...keyed, ...either], folders, panes: pick(args, spec.panes), either };
}

/** What a tmux pane is running, as tmux says: the session and conversation stamped on it and the folder it is in. */
export type PaneFacts = { sessionId?: string; conversationId?: string; folder?: string };

/** The pane targets a command names that the ledger does not already resolve, for the caller to look up before asking `attribution`. */
export function paneTargets(cmd: CommandLike, ledger: Pick<ServerLedger, "serverOf">): string[] {
  const named = namedBy(cmd);
  return [...named.panes, ...named.either.filter((v) => ledger.serverOf(v) === undefined)];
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
};

const who = (server: string): string => (server === DEFAULT_SERVER ? "the default server" : `server ${server}`);

/** Why `server` may not act on a folder, or null when it may. */
function folderRefusal(ctx: AttributionContext, server: string, folder: string, cmd: CommandLike): string | null {
  const start = STARTS.has(cmd.command);
  if (ctx.heldAll) return `${ctx.problem}, so ${folder} cannot be matched to a server and ${start ? "no session starts there" : `${cmd.command} waits`} until it is fixed: cast server ls`;
  const ruled = resolveServerForFolder(ctx.rules, folder);
  if (ruled === server && ctx.held && folderIsRuled(ctx.rules, folder)) return `${folder} is under a server rule, and the server rules cannot be applied (${ctx.problem}): cast server ls`;
  if (ruled === server) return null;
  return start
    ? `${folder} is set to ${who(ruled)}, so ${who(server)} cannot start a session there. Set it with: cast server rule add ${folder} ${server}`
    : `${folder} is set to ${who(ruled)}, so ${who(server)} cannot run ${cmd.command} there`;
}

/**
 * Why `server` may not run `cmd`, or null when it may. A session or
 * conversation another server owns, a parent session another server owns, a
 * folder another server's rule owns and a pane running another server's session
 * each refuse it. The command's own session decides it before its folder does
 * (a folder's rule only places a new session), and a start that names neither
 * is placed by its folder.
 */
export function attributionRefusal(ctx: AttributionContext, server: string, cmd: CommandLike): string | null {
  const named = namedBy(cmd);
  for (const id of named.ids) {
    const owner = ctx.ledger.serverOf(id);
    if (owner && owner !== server) return `session ${id.slice(0, 12)} syncs to ${who(owner)}, not ${server}: one session, one server`;
    if (!owner && ctx.heldAll && !STARTS.has(cmd.command) && !named.either.includes(id)) return `${ctx.problem}, so which server ${id.slice(0, 12)} belongs to is unknown and ${cmd.command} waits until it is fixed: cast server ls`;
  }
  const decided = named.own.some((id) => ctx.ledger.serverOf(id) === server);
  if (!decided) {
    for (const folder of named.folders) {
      const why = folderRefusal(ctx, server, folder || ctx.home, cmd);
      if (why) return why;
    }
  }
  for (const target of [...named.panes, ...named.either.filter((v) => ctx.ledger.serverOf(v) === undefined)]) {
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
