import { useMemo, useRef } from "react";
import { useConvex } from "convex/react";
import { useAuthToken } from "@convex-dev/auth/react";
import { readOnce } from "../lib/readOnce";
import { useInboxStore } from "../store/inboxStore";

export type OneShotReader = { query: (query: any, args: any) => Promise<any> };

// Moves whenever the store is emptied for an account change or a sign-out, on
// web and phone alike (clearProtectedInboxMemory), and not when the same
// account's sign-in renews.
const accountEpoch = () => useInboxStore.getState().syncLogFloorEpoch;

/** A stand-in for the Convex client whose reads skip the socket's queue
 *  (readOnce), for the message pages a person waits on. It keeps its identity
 *  when the sign-in renews, so a page being read is not asked for twice. A
 *  page read for an account the window has since left is refused: its caller
 *  would file it in the next account's store. */
export function useOneShotReader(): OneShotReader {
  const convex = useConvex();
  const token = useAuthToken();
  const tokenRef = useRef(token);
  tokenRef.current = token;
  return useMemo(() => ({
    query: async (query: any, args: any) => {
      const asked = accountEpoch();
      const answer = await readOnce(convex, query, args, tokenRef.current);
      if (accountEpoch() !== asked) throw new Error("The account changed while this was read");
      return answer;
    },
  }), [convex]);
}
