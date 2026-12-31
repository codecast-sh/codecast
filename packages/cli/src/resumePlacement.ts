// Where a resumed or freshly delivered session may run on this machine, and
// the words a refusal puts on the conversation. Pure: the daemon supplies the
// resolved checkout and the conversation's recorded project; nothing here
// touches the filesystem, the sync service or tmux.

import * as path from "node:path";
import { isResumableCwd } from "./projectPathResolver.js";
import { folderOnThisMachine, folderUnderHome } from "@codecast/shared/team/folderLists";

export const UNSAFE_PATH_RE = /[;|&`$(){}<>"\r\n\0]/;

/** What a conversation records about its project (a fetched export, or the
 *  server's project info): enough to place it, and to say whether it names a
 *  repo at all. */
export type ConversationProjectInfo = {
  project_path?: string | null;
  git_root?: string | null;
  git_remote_url?: string | null;
  /** The server knows the repository as this person's own (convex lib/ownRemote.ts). */
  git_remote_own?: boolean;
};

// Does the conversation name a project at all? A blank quick-create records
// nothing; anything else — a path, a repo root, a remote — is a repo the
// session must run in, and $HOME is never a substitute for it.
export function conversationNamesRepo(conv: ConversationProjectInfo | null | undefined): boolean {
  return isResumableCwd(conv?.project_path) || !!conv?.git_root?.trim() || !!conv?.git_remote_url?.trim();
}

export type FreshDeliveryPlacement =
  | { kind: "run"; cwd: string }
  | { kind: "refuse"; reason: "no_local_checkout" | "remote_no_project" };

// Where a fresh delivery session (startFreshSessionForDelivery) may run once
// the resolver has spoken. A resolved checkout runs there. A conversation that
// names a repo the resolver could not place is refused — the message stays
// pending and the caller surfaces "clone it first" — rather than running in
// $HOME on whichever machine happened to take the delivery. $HOME is only for
// a conversation with no project at all, and only on a local device; a remote
// box would run it under the wrong identity and context.
export function placeFreshDeliverySession(args: {
  resolvedCwd: string | null;
  conversation: ConversationProjectInfo | null | undefined;
  isRemote: boolean;
  home: string;
}): FreshDeliveryPlacement {
  if (args.resolvedCwd) return { kind: "run", cwd: args.resolvedCwd };
  if (conversationNamesRepo(args.conversation)) return { kind: "refuse", reason: "no_local_checkout" };
  if (args.isRemote) return { kind: "refuse", reason: "remote_no_project" };
  return { kind: "run", cwd: args.home };
}

// "Clone it first" is only an actionable banner when there is a git remote to
// clone. This predicate is consulted ONLY after every resolution attempt has
// already failed (recorded path absent here, no git-remote checkout, and no
// convention/ancestor match via resolveLocalRepo). At that point a recorded path
// alone gives the user nothing to act on — they can't recreate another machine's
// home dir, and "No local checkout for <unknown remote> (recorded path
// /Users/m1/…)" is a dead end. So a foreign path with no remote is suppressed
// (stay silent, clear any stale banner); only a nameable remote earns the banner.
export function noLocalCheckoutBannerActionable(args: {
  remote: string | null | undefined;
  recordedPath?: string | null | undefined;
}): boolean {
  return !!args.remote;
}

// The banner itself, shared by start_session and every resume/delivery refusal.
export function noLocalCheckoutError(remote: string | null | undefined, recordedPath: string | null | undefined): string {
  return `No local checkout for ${remote ?? "<unknown remote>"} (recorded path ${recordedPath ?? "unknown"} doesn't exist here). Clone it first.`;
}

// The start_session banner when the folder is missing and no remote names a
// repo to clone: the session has to start somewhere this machine has.
export function missingFolderError(recordedPath: string): string {
  return `${recordedPath} isn't on this machine. Start the session in a folder this machine has.`;
}

/** Where a start that found no checkout of its repo here clones one: the same
 *  place under this machine's home as the checkout the session was started
 *  for (a repo outside any home lands at ~/<name>), with the session's folder
 *  inside it. Null when there is no repo to clone or no honest place for it. */
export function cloneDestination(
  rawPath: string,
  recorded: { git_root: string | null; git_remote_url: string | null } | null,
  home: string | undefined,
): { root: string; cwd: string } | null {
  if (!home || !recorded?.git_remote_url || !rawPath || !path.isAbsolute(rawPath)) return null;
  const raw = path.resolve(rawPath);
  const recordedRoot = recorded.git_root && (raw === path.resolve(recorded.git_root) || raw.startsWith(path.resolve(recorded.git_root) + path.sep))
    ? path.resolve(recorded.git_root)
    : raw;
  const root = folderUnderHome(recordedRoot) === null
    ? path.join(home, path.basename(recordedRoot))
    : folderOnThisMachine(recordedRoot, home);
  if (UNSAFE_PATH_RE.test(root) || path.resolve(root) === path.resolve(home) || !root.startsWith(path.resolve(home) + path.sep)) return null;
  return { root, cwd: root + raw.slice(recordedRoot.length) };
}

// The start_session banner when the folder is one the person excluded from
// sync: the agent would run, but nothing it says would ever reach codecast.
// `onThisMachine`: the exclusion is this machine's own (excluded_paths or an
// organization's policy), which the synced-folders list cannot lift.
export const EXCLUDED_FOLDER_START = "is excluded from sync";
export function excludedFolderStartError(folder: string, onThisMachine: boolean): string {
  return onThisMachine
    ? `${folder} ${EXCLUDED_FOLDER_START} on this machine, so this session's replies would never reach codecast.`
    : `${folder} ${EXCLUDED_FOLDER_START}, so this session's replies would never reach codecast. Sync the folder, then restart the session.`;
}

// The same refusal for a session that already ran somewhere else.
// `cantTravel`: why the folder can't be copied between machines at all
// (folderSync's refusedFolder, e.g. a /tmp path), so no machine was asked.
export function missingResumeFolderError(recordedPath: string, peerFailure?: string, cantTravel?: string | null): string {
  if (cantTravel) return `${cantTravel}, so it can't be copied here from the machine that has it. Start the session on that machine.`;
  if (peerFailure) return `${recordedPath} isn't on this machine and couldn't be fetched from your other machines: ${peerFailure}`;
  return `${recordedPath} isn't on this machine and no repository is recorded to clone. Move the session to a machine that has it.`;
}

// A new session started in a folder that isn't here yet (the new-session
// picker's "create" choice) gets that folder. Only a plain folder inside this
// machine's home: a recorded remote, or a repo root other than the folder
// itself (pickers stamp git_root = the folder on a fresh start), means a
// checkout to clone, not an empty directory to invent; a path outside home
// came from another machine.
export function creatableStartFolder(
  rawPath: string,
  home: string | undefined,
  recorded: { git_root: string | null; git_remote_url: string | null } | null,
): string | null {
  if (!home || !rawPath || !path.isAbsolute(rawPath) || UNSAFE_PATH_RE.test(rawPath)) return null;
  if (recorded?.git_remote_url) return null;
  const resolved = path.resolve(rawPath);
  if (recorded?.git_root && path.resolve(recorded.git_root) !== resolved) return null;
  return resolved.startsWith(path.resolve(home) + path.sep) ? resolved : null;
}
