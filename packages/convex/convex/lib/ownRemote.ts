// Whether a repository is one a person already works with, asked before one of
// their machines clones it by itself. A clone is followed by an agent starting
// there, which runs what the repository says to run, so an address that only
// came along with someone else's session is not enough: the machine then says
// "clone it first", and one clone by hand settles it.
import { normalizeGitRemote } from "@codecast/shared/contracts/gitRemote";
import { normalizeRemoteAddress } from "@codecast/shared/contracts/remoteUrl";
import type { Id } from "../_generated/dataModel";

type Ctx = { db: any };
const MAX_HOPS = 10;
const ROWS = 50;

/**
 * Whether `userId` began this session themselves. A session taken over from
 * someone else keeps its author, and a fork (or an agent switch, which copies
 * the session it replaces) carries the address of the session it was made
 * from, so it counts as the person's only when that one does. An original that
 * is gone, or a chain too long to follow, counts as someone else's.
 */
async function begunBy(ctx: Ctx, userId: Id<"users">, conv: any): Promise<boolean> {
  let row = conv;
  for (let hop = 0; hop < MAX_HOPS; hop++) {
    if (!row || String(row.author_user_id ?? row.user_id) !== String(userId)) return false;
    const from = row.forked_from ?? (row.parent_message_uuid === "agent-switch" ? row.parent_conversation_id : undefined);
    if (!from) return true;
    row = await ctx.db.get(from);
  }
  return false;
}

/** The ways one repository's address is commonly written, `address` as given first. */
function spellings(address: string, key: string): string[] {
  const [host, ...path] = key.split("/");
  const repo = path.join("/");
  return [...new Set([address, ...[repo, `${repo}.git`].flatMap((p) => [`https://${host}/${p}`, `git@${host}:${p}`, `ssh://git@${host}/${p}`])])];
}

/** Whose repositories count for a machine that runs `conv` as `runnerId`: its own person's and, on a team's agent machine, whoever began the session there. */
export async function peopleOf(ctx: Ctx, runnerId: Id<"users">, conv: any): Promise<Id<"users">[]> {
  if (!conv.author_user_id || String(conv.author_user_id) === String(runnerId)) return [runnerId];
  return (await ctx.db.get(runnerId))?.is_bot ? [runnerId, conv.author_user_id] : [runnerId];
}

/** Whether `remote` is a repository one of `userIds` has worked in: `conv` itself when they began it, else any session they began there. */
export async function isOwnRemote(ctx: Ctx, userIds: Id<"users">[], conv: any, remote: string | null | undefined): Promise<boolean> {
  const address = normalizeRemoteAddress(remote);
  if (!address) return false;
  const key = normalizeGitRemote(address);
  const same = (url: string | undefined) => !!url && (normalizeRemoteAddress(url) === address || (!!key && normalizeGitRemote(url) === key));
  for (const userId of new Set(userIds)) {
    if (conv && same(conv.git_remote_url) && await begunBy(ctx, userId, conv)) return true;
    for (const url of key ? spellings(address, key) : [address]) {
      const rows = await ctx.db.query("conversations")
        .withIndex("by_user_git_remote_url", (q: any) => q.eq("user_id", userId).eq("git_remote_url", url))
        .order("desc").take(ROWS);
      for (const row of rows) if (await begunBy(ctx, userId, row)) return true;
    }
    // What they began on a team machine runs under that machine's account.
    const elsewhere = await ctx.db.query("conversations")
      .withIndex("by_author", (q: any) => q.eq("author_user_id", userId)).order("desc").take(ROWS);
    for (const row of elsewhere) if (same(row.git_remote_url) && await begunBy(ctx, userId, row)) return true;
  }
  return false;
}
