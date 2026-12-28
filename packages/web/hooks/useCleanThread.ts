import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { useConvex } from "convex/react";
import { useAuthToken } from "@convex-dev/auth/react";
import { useInboxStore } from "../store/inboxStore";
import { cleanThreadBehind, joinCleanTail, type CleanThreadRow } from "../lib/cleanThreadCache";
import { pinDetailRows } from "../lib/detailRows";
import { httpQuery } from "../lib/httpQuery";
import { shareTokenArg } from "../lib/shareTokenScope";
import { syncCleanThread, type CleanRead } from "./cleanThreadSync";

type Message = { _id: string; role: string; timestamp: number; content?: string };

/**
 * A role's thread as its clean view reads it: what the store holds of it,
 * joined to the live tail. `null` while the view reads raw messages instead:
 * the thread is not drawn clean, or the server could not answer.
 */
export function useCleanThread<M extends Message>(conversationId: string, clean: boolean, tail: M[]): {
  messages: M[];
  hasMoreAbove: boolean;
  loadingOlder: boolean;
  loadOlder: () => void;
} | null {
  const convex = useConvex();
  const token = useAuthToken();
  const held = useInboxStore((st) => (clean ? ((st as any).cleanThreads?.[conversationId] as CleanThreadRow<M> | undefined) : undefined));
  const [olderLoading, setOlderLoading] = useState(false);
  const [failed, setFailed] = useState<string | null>(null);

  // A person is waiting on these rows, so they skip the socket's queue.
  const read: CleanRead = useCallback(
    (query, args) => (token || args.share_token ? httpQuery(query, args, token, convex.url) : convex.query(query, args)) as ReturnType<CleanRead>,
    [convex, token],
  );
  const load = useCallback((older: boolean) => {
    if (older) setOlderLoading(true);
    return syncCleanThread(read, conversationId, older)
      .then((ok) => { setFailed(ok ? null : conversationId); })
      .catch((err: unknown) => {
        console.warn("[useCleanThread] read failed", { conversationId, err });
        setFailed(conversationId);
      })
      .finally(() => { if (older) setOlderLoading(false); });
  }, [read, conversationId]);

  // eslint-disable-next-line no-restricted-syntax -- holds the open thread's row against eviction
  useEffect(() => (clean ? pinDetailRows("cleanThreads", [conversationId]) : undefined), [clean, conversationId]);

  // Once per visit, and again when the live tail was replaced by a window that
  // starts past what is held (a long absence, a refetched snapshot).
  const visitRef = useRef<string | null>(null);
  const behind = cleanThreadBehind(held, tail);
  const ready = clean && (!!token || !!shareTokenArg(conversationId).share_token);
  // eslint-disable-next-line no-restricted-syntax -- one-shot history read; the tail subscription is the live path
  useEffect(() => {
    if (!ready || (!behind && visitRef.current === conversationId)) return;
    visitRef.current = conversationId;
    void load(false);
  }, [ready, behind, conversationId, load]);

  const messages = useMemo(() => (held ? joinCleanTail(held, tail) : tail), [held, tail]);
  const loadOlder = useCallback(() => { void load(true); }, [load]);
  return useMemo(
    () => (!clean || (!held && failed === conversationId) ? null : { messages, hasMoreAbove: held ? held.before !== null : true, loadingOlder: olderLoading || !held, loadOlder }),
    [clean, held, failed, conversationId, messages, olderLoading, loadOlder],
  );
}
