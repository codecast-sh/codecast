import { useMemo, useRef } from "react";
import { useConvex } from "convex/react";
import { useAuthToken } from "@convex-dev/auth/react";
import { readOnce } from "../lib/readOnce";

/** A stand-in for the Convex client whose reads skip the socket's queue
 *  (readOnce), for the message pages a person waits on. It keeps its identity
 *  when the sign-in renews, so a page being read is not asked for twice. */
export function useOneShotReader(): { query: (query: any, args: any) => Promise<any> } {
  const convex = useConvex();
  const token = useAuthToken();
  const tokenRef = useRef(token);
  tokenRef.current = token;
  return useMemo(() => ({ query: (query: any, args: any) => readOnce(convex, query, args, tokenRef.current) }), [convex]);
}
