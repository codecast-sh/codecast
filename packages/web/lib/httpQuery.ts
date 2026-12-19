import { getFunctionName, type FunctionArgs, type FunctionReference, type FunctionReturnType } from "convex/server";
import { convexToJson, jsonToConvex, type Value } from "convex/values";
import { CONVEX_URL } from "./convexUrl";

/** Run one Convex query over HTTP instead of the window's socket. The socket
 *  answers a window's requests one at a time behind every live subscription
 *  it holds, so on a busy account a new query there waits many seconds; this
 *  path is answered on its own. Use it for a one-shot read a person is
 *  waiting on (a jump's window), never for data that must stay live. */
export async function httpQuery<Query extends FunctionReference<"query">>(
  query: Query,
  args: FunctionArgs<Query>,
  token: string | null | undefined,
): Promise<FunctionReturnType<Query>> {
  const res = await fetch(`${CONVEX_URL}/api/query`, {
    method: "POST",
    headers: { "content-type": "application/json", ...(token ? { Authorization: `Bearer ${token}` } : {}) },
    body: JSON.stringify({ path: getFunctionName(query), args: convexToJson(args as Value), format: "json" }),
  });
  if (!res.ok) throw new Error(`httpQuery ${getFunctionName(query)}: HTTP ${res.status}`);
  const body = await res.json();
  if (body.status !== "success") throw new Error(`httpQuery ${getFunctionName(query)}: ${body.errorMessage ?? body.status}`);
  return jsonToConvex(body.value) as FunctionReturnType<Query>;
}
