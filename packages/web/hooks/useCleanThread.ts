import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { useConvex } from "convex/react";
import { useAuthToken } from "@convex-dev/auth/react";
import { useInboxStore } from "../store/inboxStore";
import { cleanThreadBehind, cleanThreadEdited, deletedRows, joinCleanTail, type CleanThreadRow } from "../lib/cleanThreadCache";
import { pinDetailRows } from "../lib/detailRows";
import { httpQuery } from "../lib/httpQuery";
import { shareTokenArg } from "../lib/shareTokenScope";
import { rereadAfterDelete, rereadCleanThread, syncCleanThread, transcriptRevision, type CleanRead } from "./cleanThreadSync";

type Message = { _id: string; role: string; timestamp: number; content?: string };

/**
 * A role's thread as its clean view reads it: what the store holds of it,
 * joined to the raw tail, live after `live`. `null` while the view reads raw messages instead:
 * the thread is not drawn clean, or the server could not answer and there is
 * nothing held, or a gap between it and the tail. Raw pages close that gap as
 * the reader scrolls, and the clean thread is back once they meet.
 */
export function useCleanThread<M extends Message>(conversationId: string, clean: boolean, tail: M[], live: number | null): {
  messages: M[];
  hasMoreAbove: boolean;
  loadingOlder: boolean;
  /** The rows above could not be read. Nothing asks again by itself. */
  olderFailed: boolean;
  loadOlder: () => void;
} | null {
  const convex = useConvex();
  const token = useAuthToken();
  const held = useInboxStore((st) => (clean ? ((st as any).cleanThreads?.[conversationId] as CleanThreadRow<M> | undefined) : undefined));
  const [olderLoading, setOlderLoading] = useState(false);
  const [failed, setFailed] = useState<string | null>(null);
  const [stopped, setStopped] = useState<string | null>(null);

  // A person is waiting on these rows, so they skip the socket's queue.
  const read: CleanRead = useCallback(
    (query, args) => (token || args.share_token ? httpQuery(query, args, token, convex.url) : convex.query(query, args)) as ReturnType<CleanRead>,
    [convex, token],
  );
  const load = useCallback((older: boolean) => {
    if (older) setOlderLoading(true);
    return syncCleanThread(read, conversationId, older)
      .then((end) => {
        if (!older) setFailed(end === "failed" ? conversationId : null);
        setStopped(end === "stopped" ? conversationId : null);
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

  // An older row was edited since the thread was read, now or between visits.
  // The live tail never says so. One try per revision and visit.
  const revision = useInboxStore((st) => (clean ? transcriptRevision(st, conversationId) : 0));
  const edited = cleanThreadEdited(held, revision);
  const rereadRef = useRef<string | null>(null);
  // eslint-disable-next-line no-restricted-syntax -- one-shot history read; the tail subscription is the live path
  useEffect(() => {
    if (!rereadRef.current?.startsWith(conversationId)) rereadRef.current = null;
    if (!ready || !edited || rereadRef.current === `${conversationId}:${revision}`) return;
    rereadRef.current = `${conversationId}:${revision}`;
    void rereadCleanThread(read, conversationId);
  }, [ready, edited, revision, conversationId, read]);

  // Rows the live tail says were deleted. One try per set of them.
  const deleted = useMemo(() => (held ? deletedRows(held, tail, live ?? Infinity).map((r) => r._id).join() : ""), [held, tail, live]);
  const deletedRef = useRef("");
  // eslint-disable-next-line no-restricted-syntax -- one-shot history read; the tail subscription is the live path
  useEffect(() => {
    if (!ready || !deleted || deletedRef.current === deleted) return;
    deletedRef.current = deleted;
    void rereadAfterDelete(read, conversationId);
  }, [ready, deleted, conversationId, read]);

  const messages = useMemo(() => (held ? joinCleanTail(held, tail, live ?? Infinity) : tail), [held, tail, live]);
  const loadOlder = useCallback(() => { void load(true); }, [load]);
  return useMemo(
    () => (!clean || ((!held || behind) && failed === conversationId) ? null : { messages, hasMoreAbove: held ? held.before !== null : true, loadingOlder: olderLoading || !held, olderFailed: stopped === conversationId, loadOlder }),
    [clean, held, behind, failed, stopped, conversationId, messages, olderLoading, loadOlder],
  );
}
