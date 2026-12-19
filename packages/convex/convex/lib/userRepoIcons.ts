// Repo icons (schema user_repo_icons): the daemon's guess and the person's
// choice, per user and repo. A row is the owner's own and is read by its owner
// alone: the list reads one index range of the viewer's rows and no session,
// so it never reruns because a teammate's conversation moved. A teammate's
// session tile draws as it did before (the letter tile) until they have a row
// of their own. The guess image is a storage object that only its row refers to.
import type { Id } from "../_generated/dataModel";
import { isGitRemoteKey } from "@codecast/shared/contracts/gitRemote";
import { normalizeRepoIconChoice, repoIconPngProblem, type RepoIconChoice } from "@codecast/shared/contracts/repoIcon";
import { parseProjectIcon } from "@codecast/shared/contracts/projectIcon";
import { checkedProjectIcon } from "./projectIcon";

/** Rows one user may hold. */
export const MAX_REPO_ICONS_PER_USER = 500;

/** The wire row a client stores. `guess_image` (a storage id) rides only while the guess is what is drawn. */
export interface RepoIconRow {
  _id: Id<"user_repo_icons">;
  user_id: Id<"users">;
  repo_key: string;
  /** `${user_id}|${repo_key}`: a client paints its own pick under this key until this row supersedes it (altKey). */
  client_key: string;
  choice: string;
  /** Whether a guess is held, even when the choice hides it: the picker offers the way back to it. */
  has_guess?: boolean;
  guess_image?: string;
  updated_at: number;
}

const drawsGuess = (choice: string | undefined): boolean => choice === undefined || choice === "guess";

export function toWire(row: any): RepoIconRow {
  return {
    _id: row._id,
    user_id: row.user_id,
    repo_key: row.repo_key,
    client_key: `${row.user_id}|${row.repo_key}`,
    choice: row.choice ?? "guess",
    ...(row.guess_storage_id ? { has_guess: true } : {}),
    ...(drawsGuess(row.choice) && row.guess_storage_id ? { guess_image: String(row.guess_storage_id) } : {}),
    updated_at: row.updated_at,
  };
}

async function ownRow(ctx: { db: any }, userId: Id<"users">, repoKey: string): Promise<any | null> {
  return await ctx.db.query("user_repo_icons").withIndex("by_user_repo", (q: any) => q.eq("user_id", userId).eq("repo_key", repoKey)).first();
}

/** What a daemon's report says once it is checked: the repo key and the PNG's bytes. The daemon sends the key `normalizeGitRemote` made, never the remote itself; anything else is refused, so a sign-in a remote carried has nowhere to land. Throws on anything a repo icon may not be. */
export function checkedGuessReport(args: { repo_key: string; hash: string; png: string }): { repoKey: string; bytes: Uint8Array } {
  if (!isGitRemoteKey(args.repo_key)) throw new Error("That key names no repository");
  if (!/^[0-9a-f]{8,40}$/.test(args.hash)) throw new Error("A repo icon needs its hash");
  const problem = repoIconPngProblem(args.png);
  if (problem) throw new Error(problem);
  return { repoKey: args.repo_key, bytes: Uint8Array.from(atob(args.png), (c) => c.charCodeAt(0)) };
}

/** Whether the user's row for the repo already holds this guess: the action stores nothing then. */
export async function guessIsCurrent(ctx: { db: any }, userId: Id<"users">, repoKey: string, hash: string): Promise<boolean> {
  const row = await ownRow(ctx, userId, repoKey);
  return !!row && row.guess_hash === hash && !!row.guess_storage_id;
}

/** Whether the user already holds as many rows as one person may: the list reads no more than that, so a row past it would never show. */
async function atCap(ctx: { db: any }, userId: Id<"users">): Promise<boolean> {
  const held = await ctx.db.query("user_repo_icons").withIndex("by_user_repo", (q: any) => q.eq("user_id", userId)).take(MAX_REPO_ICONS_PER_USER);
  return held.length >= MAX_REPO_ICONS_PER_USER;
}

const dropObject = async (ctx: { storage: any }, id: Id<"_storage"> | undefined): Promise<void> => {
  if (!id) return;
  try {
    await ctx.storage.delete(id);
  } catch {
    // Already gone: nothing else refers to it.
  }
};

/** The daemon's report, its PNG already stored: record the storage id and hash, and drop the object it replaces. Never touches `choice`. The new object is dropped instead when the row has no room or already holds the hash. */
export async function recordGuess(ctx: { db: any; storage: any }, userId: Id<"users">, args: { repo_key: string; hash: string; storage_id: Id<"_storage"> }): Promise<{ stored: boolean }> {
  const row = await ownRow(ctx, userId, args.repo_key);
  if (!row) {
    if (await atCap(ctx, userId)) {
      await dropObject(ctx, args.storage_id);
      return { stored: false };
    }
    await ctx.db.insert("user_repo_icons", { user_id: userId, repo_key: args.repo_key, guess_hash: args.hash, guess_storage_id: args.storage_id, updated_at: Date.now() });
    return { stored: true };
  }
  if (row.guess_hash === args.hash && row.guess_storage_id) {
    await dropObject(ctx, args.storage_id);
    return { stored: false };
  }
  await ctx.db.patch(row._id, { guess_hash: args.hash, guess_storage_id: args.storage_id, updated_at: Date.now() });
  await dropObject(ctx, row.guess_storage_id);
  return { stored: true };
}

/** The person's choice for a repo, on their own row. "guess" with no guess held and no row yet leaves no row. */
export async function setChoice(ctx: { db: any }, userId: Id<"users">, repoKey: string, raw: string): Promise<{ choice: RepoIconChoice }> {
  if (!isGitRemoteKey(repoKey)) throw new Error("That is not a repo");
  const choice = normalizeRepoIconChoice(raw);
  // An uploaded image must be a small raster object the server holds (as for a project's icon).
  if (parseProjectIcon(choice)?.kind === "image") await checkedProjectIcon(ctx, choice);
  const row = await ownRow(ctx, userId, repoKey);
  if (!row) {
    if (choice === "guess") return { choice };
    if (await atCap(ctx, userId)) throw new Error(`You can keep icons for at most ${MAX_REPO_ICONS_PER_USER} repos`);
    await ctx.db.insert("user_repo_icons", { user_id: userId, repo_key: repoKey, choice, updated_at: Date.now() });
  } else {
    await ctx.db.patch(row._id, { choice: choice === "guess" ? undefined : choice, updated_at: Date.now() });
  }
  return { choice };
}

/** Every repo icon the viewer holds: one indexed read of their own rows, and no other table. */
export async function ownRepoIcons(ctx: { db: any }, viewerId: Id<"users">): Promise<RepoIconRow[]> {
  const own = await ctx.db.query("user_repo_icons").withIndex("by_user_repo", (q: any) => q.eq("user_id", viewerId)).take(MAX_REPO_ICONS_PER_USER);
  return own.map(toWire);
}
