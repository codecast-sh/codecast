// /cli/repo-lease's ask. Apart from repoLeases.ts, whose graph http.ts would otherwise load on every request.
import { api, internal } from "../_generated/api";
import type { LeaseAnswer } from "../repoLeases";

/** A take is answered by the query when it changes nothing, and everything else by the mutation. */
export async function askLease(ctx: any, body: any): Promise<LeaseAnswer> {
  const quiet = body?.op === "take" ? await ctx.runQuery(internal.repoLeases.quietLease, { ...body, now: Date.now() }) : null;
  return quiet ?? await ctx.runMutation(api.repoLeases.lease, body);
}
