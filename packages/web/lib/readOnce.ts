import type { FunctionArgs, FunctionReference, FunctionReturnType } from "convex/server";
import { httpQuery } from "./httpQuery";

type SocketClient = { url: string; query: (query: any, args: any) => Promise<any> };

/** One read a person is waiting on. It goes over HTTP, past the socket's
 *  queue. HTTP asks once, so a failed read goes to the socket, which waits out
 *  a lost connection and renews an expired sign-in. With neither a sign-in nor
 *  a share token there is nothing to read with over HTTP yet, so the socket is
 *  asked straight away. */
export async function readOnce<Query extends FunctionReference<"query">>(
  convex: SocketClient,
  query: Query,
  args: FunctionArgs<Query>,
  token: string | null | undefined,
): Promise<FunctionReturnType<Query>> {
  if (token || (args as { share_token?: string }).share_token) {
    try {
      return await httpQuery(query, args, token, convex.url);
    } catch (err) {
      console.warn("[readOnce] HTTP read failed, asking over the socket", { err });
    }
  }
  return convex.query(query, args);
}
