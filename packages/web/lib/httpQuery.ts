import { ConvexHttpClient } from "convex/browser";
import type { FunctionArgs, FunctionReference, FunctionReturnType } from "convex/server";
import { CONVEX_URL } from "./convexUrl";

/** Run one Convex query over HTTP instead of the window's socket. The socket
 *  answers a window's requests one at a time behind every live subscription
 *  it holds, so on a busy account a new query there waits many seconds; this
 *  path is answered on its own. Use it for a one-shot read a person is
 *  waiting on (a jump's window), never for data that must stay live. A client
 *  per call, since its auth is per client and these reads are rare. */
export function httpQuery<Query extends FunctionReference<"query">>(
  query: Query,
  args: FunctionArgs<Query>,
  token: string | null | undefined,
): Promise<FunctionReturnType<Query>> {
  const client = new ConvexHttpClient(CONVEX_URL, { logger: false });
  if (token) client.setAuth(token);
  return client.query(query, args);
}
