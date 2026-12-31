// A repository's merge queue, read from where it is kept (contracts/mergeQueue.ts): one GitHub call, no copy.
import { parseMergeQueue, type MergeQueueRead } from "@codecast/shared/contracts/mergeQueue";
import { normalizeRepository } from "@codecast/shared/contracts";
import type { Id } from "../_generated/dataModel";
import { internal } from "../_generated/api";
import { installationToken } from "./repoGitHub";

const QUEUE_REF = "refs/line/queue/main";
const READ_MS = 10_000;

/** A failure that may pass reads "unread" with its reason; a repository codecast, or this viewer, has no access to reads
 *  "no_access", which asking again does not change. "none" only when GitHub, reading the repository, says the ref is absent. */
export async function readMergeQueue(ctx: any, userId: Id<"users">, name: string, fetcher: typeof fetch = fetch): Promise<MergeQueueRead> {
  const unread = (why: string): MergeQueueRead => ({ state: "unread", at: Date.now(), why });
  const noAccess = (why: string): MergeQueueRead => ({ state: "no_access", at: Date.now(), why });
  const repository = normalizeRepository(name);
  if (!/^[\w.-]+\/[\w.-]+$/.test(repository)) return noAccess("Not a GitHub repository");
  const access = await ctx.runQuery(internal.repos.repoAccess, { repository, user_id: userId });
  if (!access) return noAccess("You can't read this repository");
  if (!access.installation_id) return noAccess("Codecast has no GitHub access to this repository");
  try {
    // The commit endpoint takes a ref of any kind; GitHub's GraphQL answers null for one that is no branch or tag.
    const res = await fetcher(`https://api.github.com/repos/${repository}/commits/${QUEUE_REF}`, {
      headers: { Authorization: `Bearer ${await installationToken(ctx, access)}`, Accept: "application/vnd.github+json", "X-GitHub-Api-Version": "2022-11-28", "Cache-Control": "no-cache" },
      signal: AbortSignal.timeout(READ_MS),
    });
    if (res.status === 422 && /^No commit found/.test((await res.json().catch(() => null))?.message ?? "")) return { state: "none", at: Date.now() };
    if (!res.ok) return unread(`GitHub answered ${res.status}`);
    const body = await res.json();
    try {
      return { state: "read", queue: parseMergeQueue(body?.commit?.message ?? "", Date.now()) };
    } catch (err) {
      return unread((err as Error).message);
    }
  } catch {
    return unread("GitHub could not be reached");
  }
}
