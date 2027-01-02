// Which `commits` row a team means by a sha, and what a row may take from whom.
//
// A sha is public knowledge and any checkout can report one under any
// repository name, so a lookup by sha alone reaches other people's rows. Every
// writer finds its row here: the team's own, or one a member of it recorded
// before the team was known. When there is neither, the writer inserts a row of
// its own, and the same commit stands once per team. A leaf, so messages.ts (every
// synced message) does not load gitActivity and the GitHub modules behind it.
//
// A row carries its files with their patches, up to 1 MiB, and Convex ends a
// function that reads too much. A filter does not help: what it drops was still
// read. So a team's rows come from the by_team_sha index, and each read has Room.
import { getConvexSize } from "convex/values";
import type { Doc, Id } from "../_generated/dataModel";
import { isTeamMember } from "../privacy";
import { canAccessCommit } from "./access";
import { isHarnessScratch, normalizeRepository } from "./gitRefs";

type Commit = Doc<"commits">;
type CommitFile = NonNullable<Commit["files"]>[number];

/** What is left of a read. It ends with the row that uses up either, so it can pass `bytes` by that one row. */
export type Room = { rows: number; bytes: number };

const MIB = 1024 * 1024;
/** Rows of one sha a lookup reads per team. A team has one, or a few when several of its repositories or sessions hold the commit. */
export const SHA_ROWS = 20;
/** What one such lookup reads of large rows. */
export const SHA_BYTES = MIB;
/** What a lookup reads of its own teams' rows, all teams together. */
const OWN_BYTES = 4 * MIB;
/** The same for one commit in one team, where the row that names the repository ends the read. */
const oneTeamRoom = (): Room => ({ rows: SHA_ROWS, bytes: MIB });
/** What a lookup reads of rows anybody may have written: those without a team, and those reached only through a session. */
export const outsideRoom = (): Room => ({ rows: 50, bytes: MIB });

/** Rows of a query in its order, while there is room, up to and with the first one that is `enough`. */
export async function rowsWithin<T>(query: AsyncIterable<T>, room: Room, enough?: (row: T) => boolean | Promise<boolean>): Promise<T[]> {
  const rows: T[] = [];
  if (room.rows <= 0 || room.bytes <= 0) return rows;
  for await (const row of query) {
    rows.push(row);
    room.rows -= 1;
    room.bytes -= getConvexSize(row as any);
    if ((await enough?.(row)) || room.rows <= 0 || room.bytes <= 0) break;
  }
  return rows;
}

/**
 * The first row that passes `test`, for a function that looks up many shas:
 * each lookup reads `rows` rows or 1 MiB, and all of them together `bytes`.
 */
export function finderWithin(bytes: number, rows = SHA_ROWS) {
  let left = bytes;
  return async <T>(query: AsyncIterable<T>, test: (row: T) => boolean | Promise<boolean>): Promise<T | null> => {
    const share = Math.min(left, SHA_BYTES);
    const room = { rows, bytes: share };
    let found: T | null = null;
    await rowsWithin(query, room, async (row) => {
      if (!(await test(row))) return false;
      found = row;
      return true;
    });
    left -= share - room.bytes;
    return found;
  };
}

/** What a page of commits reads of the commits table. The rest of a function's 16 MiB is for what it joins. */
export const PAGE_BYTES = 8 * MIB;

/** Which shas a lookup means: exactly this one, or every one a short sha is the start of. */
type Named = (q: any) => any;
export const shaIs = (sha: string): Named => (q) => q.eq("sha", sha);
export const shaStarts = (sha: string): Named => (sha.length === 40 ? shaIs(sha) : (q) => q.gte("sha", sha).lt("sha", `${sha}\uffff`));

/** One team's rows of a sha. `undefined` is the rows no team has. */
export const teamSha = (ctx: { db: any }, teamId: string | undefined, named: Named): AsyncIterable<Commit> =>
  ctx.db.query("commits").withIndex("by_team_sha", (q: any) => named(q.eq("team_id", teamId)));
/** A sha's rows in every team. Strangers' are among them, so it is read with a small Room only. */
export const everyTeamsSha = (ctx: { db: any }, named: Named): AsyncIterable<Commit> => ctx.db.query("commits").withIndex("by_sha", named);

/** The rows of a sha that these teams have. Each team gets an equal part of the room; when large rows use it up early, the last teams are not read. */
export async function commitRowsOfTeams(ctx: { db: any }, teamIds: string[], named: Named): Promise<Commit[]> {
  const rows: Commit[] = [];
  let left = OWN_BYTES;
  for (const teamId of teamIds) {
    const bytes = Math.min(left, Math.ceil(OWN_BYTES / teamIds.length));
    const room = { rows: SHA_ROWS, bytes };
    rows.push(...(await rowsWithin(teamSha(ctx, teamId, named), room)));
    left -= bytes - room.bytes;
  }
  return rows;
}

/**
 * The rows of a sha one person may mean: their teams', the rows with no team,
 * and those other teams have, which the person may read through a session. The
 * last two are anybody's to write, so they are read only a little way: a commit
 * readable through a session alone may be missed. Who may read a row is still
 * the caller's question.
 */
export async function commitRowsForPerson(ctx: { db: any }, userId: Id<"users">, named: Named): Promise<Commit[]> {
  const rows = [
    ...(await commitRowsOfTeams(ctx, await teamIdsOfPerson(ctx, userId), named)),
    ...(await rowsWithin(teamSha(ctx, undefined, named), outsideRoom())),
    ...(await rowsWithin(everyTeamsSha(ctx, named), outsideRoom())),
  ];
  return [...new Map(rows.map((r) => [String(r._id), r])).values()]
    .sort((a, b) => (a.sha < b.sha ? -1 : a.sha > b.sha ? 1 : a._creationTime - b._creationTime));
}

/** Every team a person is on. */
export async function teamIdsOfPerson(ctx: { db: any }, userId: Id<"users">): Promise<string[]> {
  const rows: Doc<"team_memberships">[] = await ctx.db.query("team_memberships").withIndex("by_user_id", (q: any) => q.eq("user_id", userId)).collect();
  return [...new Set(rows.map((m) => String(m.team_id)))];
}

/** The team's row that names this repository. */
export async function teamCommitRow(ctx: { db: any }, args: { sha: string; repository: string; teamId: Id<"teams"> }): Promise<Commit | null> {
  const repository = normalizeRepository(args.repository);
  const names = (c: Commit) => normalizeRepository(c.repository ?? "") === repository;
  return (await rowsWithin(teamSha(ctx, args.teamId, shaIs(args.sha)), oneTeamRoom(), names)).find(names) ?? null;
}

/**
 * The team's row for a commit. A row naming another repository is another
 * commit; one that names none came from a transcript and still counts. A row
 * with no team counts when the person behind its session is on the team, or is
 * `userId` when the caller speaks for one person. A caller with many commits
 * passes one `outside` for all of them, so rows without a team stay a small
 * part of what it reads; past it a commit gets a row of its own.
 */
export async function commitRowFor(
  ctx: { db: any },
  args: { sha: string; repository: string; teamId: Id<"teams">; userId?: Id<"users">; outside?: Room },
): Promise<Commit | null> {
  const repository = normalizeRepository(args.repository);
  const names = (c: Commit) => !!c.repository && normalizeRepository(c.repository) === repository;
  const own = await rowsWithin(teamSha(ctx, args.teamId, shaIs(args.sha)), oneTeamRoom(), names);
  const mine = own.find(names) ?? own.find((c) => !c.repository);
  if (mine) return mine;
  const theirs = async (owner: Id<"users">) => (args.userId ? String(owner) === String(args.userId) : await isTeamMember(ctx, owner, args.teamId));
  const rows = (await rowsWithoutTeam(ctx, args.sha, args.outside ?? outsideRoom(), theirs)).filter((c) => !c.repository || names(c));
  return rows.find((c) => c.repository) ?? rows[0] ?? null;
}

/** The rows of a sha no team has whose session belongs to someone `whose` takes. Anybody may have written such a row, so they are read within `outside`. */
export async function rowsWithoutTeam(ctx: { db: any }, sha: string, outside: Room, whose: (owner: Id<"users">) => Promise<boolean>): Promise<Commit[]> {
  const rows: Commit[] = [];
  for (const row of await rowsWithin(teamSha(ctx, undefined, shaIs(sha)), outside)) {
    const owner: Id<"users"> | undefined = row.conversation_id && (await ctx.db.get(row.conversation_id))?.user_id;
    if (owner && (await whose(owner))) rows.push(row);
  }
  return rows;
}

/** A commit as GitHub reported it. `files` is absent when GitHub sent no list. */
export type GithubCommitContent = Pick<Commit, "message" | "author_name" | "author_email" | "timestamp" | "files_changed" | "insertions" | "deletions"> & { files?: CommitFile[] };

/**
 * What GitHub's word changes on a row that is already there. A row whose
 * content is GitHub's keeps it, with any diff fetched since. Anything a
 * checkout or a session wrote gives way: the message, the author and the files.
 * Only its line counts stay, and only when it named exactly GitHub's files,
 * since a push names files without counting them. Its patches never stay, so
 * the next reader fetches the diff from GitHub.
 */
export function githubContentPatch(existing: Commit, commit: GithubCommitContent): Partial<Commit> {
  const { files, ...content } = commit;
  if (existing.from_github) return existing.files?.length || !files ? {} : { files };
  const counted = new Map((existing.files ?? []).map((f) => [f.filename, f]));
  const sameFiles = !!files?.length && files.length === counted.size && files.every((f) => counted.has(f.filename));
  if (!sameFiles) return { ...content, files, from_github: true };
  return {
    ...content,
    files_changed: files.length,
    insertions: existing.insertions,
    deletions: existing.deletions,
    files: files.map((f) => {
      const { additions, deletions, changes } = counted.get(f.filename)!;
      return { filename: f.filename, status: f.status, additions, deletions, changes };
    }),
    from_github: true,
  };
}

/**
 * A transcript just printed a commit hash: the commit row and event that
 * arrived from the reflog before this line synced now learn their session.
 * Called from messages.materializeFileChanges with the short hash git printed.
 */
export async function linkLocalCommitToConversation(
  ctx: { db: any },
  conversationId: Id<"conversations">,
  shortSha: string,
): Promise<void> {
  const prefix = shortSha.toLowerCase();
  const conversation = await ctx.db.get(conversationId);
  if (!conversation) return;
  const teamIds = conversation.team_id ? [String(conversation.team_id)] : await teamIdsOfPerson(ctx, conversation.user_id);
  const candidates = await commitRowsOfTeams(ctx, teamIds, shaStarts(prefix));
  for (const row of candidates) {
    if (!row.sha.startsWith(prefix) || row.conversation_id || isHarnessScratch({ branch: row.branch })) continue;
    // Linking lets the session's readers read the commit, and a transcript can
    // print any sha: only a commit the session's owner already reads is theirs.
    if (!(await canAccessCommit(ctx, conversation.user_id, row))) continue;
    // The session's own team is the row's team when both are known.
    if (conversation.team_id && conversation.team_id !== row.team_id) continue;
    await ctx.db.patch(row._id, { conversation_id: conversationId });
    const evt = await ctx.db
      .query("external_events")
      .withIndex("by_dedupe_key", (q: any) => q.eq("dedupe_key", `commit:${row.sha}`))
      .filter((q: any) => q.eq(q.field("team_id"), row.team_id))
      .first();
    if (evt && !evt.conversation_id) await ctx.db.patch(evt._id, { conversation_id: conversationId });
  }
}

/** Why a checkout's diff is not taken for a commit GitHub described. */
export const GITHUB_DIFF_ONLY = "GitHub reported this commit, so its diff comes from GitHub, and no GitHub App installation reaches this repository";
