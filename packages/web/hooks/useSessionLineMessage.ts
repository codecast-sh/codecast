import { useState } from "react";
import { useConvex, type ConvexReactClient } from "convex/react";
import { api } from "@codecast/convex/convex/_generated/api";
import { useWatchEffect } from "./useWatchEffect";

// A message named by session and line (`jx72x09:3091`) resolved to its
// message id. The server scans the session up to the line, so every line one
// render cites for a session goes out in one call (lines asked in the same
// tick are batched), and an answer is kept for the life of the tab and in
// localStorage: a line names the same message once the session has grown past
// it, so a reload reads the id without scanning again.

type Answer = { messageId: string | null };

const STORAGE_PREFIX = "cc:msgline:";
const answers = new Map<string, Answer>();
const listeners = new Map<string, Set<() => void>>();
const queued = new Map<string, Set<number>>();
let flushTimer: ReturnType<typeof setTimeout> | null = null;

const keyOf = (session: string, line: number) => `${session}:${line}`;

function readStored(key: string): Answer | undefined {
  try {
    const raw = typeof localStorage !== "undefined" ? localStorage.getItem(STORAGE_PREFIX + key) : null;
    return raw ? { messageId: raw } : undefined;
  } catch {
    return undefined;
  }
}

function settle(key: string, answer: Answer) {
  answers.set(key, answer);
  if (answer.messageId) {
    try {
      localStorage.setItem(STORAGE_PREFIX + key, answer.messageId);
    } catch {}
  }
  listeners.get(key)?.forEach((fn) => fn());
}

function flush(client: ConvexReactClient) {
  flushTimer = null;
  const batch = [...queued];
  queued.clear();
  for (const [session, lineSet] of batch) {
    const lines = [...lineSet];
    client
      .action(api.messageLines.resolve, { session, lines })
      .then((res) => {
        for (const line of lines) settle(keyOf(session, line), { messageId: res.ids[String(line)] ?? null });
      })
      .catch(() => {
        // Unresolved stays unknown (not cached), so the next mount asks again.
        for (const line of lines) listeners.get(keyOf(session, line))?.forEach((fn) => fn());
      });
  }
}

function request(client: ConvexReactClient, session: string, line: number) {
  const set = queued.get(session) ?? new Set<number>();
  set.add(line);
  queued.set(session, set);
  if (!flushTimer) flushTimer = setTimeout(() => flush(client), 0);
}

/** The id of the message at `line` of `session`: undefined while resolving, null when there is none or it is not readable. */
export function useSessionLineMessage(session: string | null, line: number | null): string | null | undefined {
  const client = useConvex();
  const key = session && line ? keyOf(session, line) : null;
  const known = () => {
    if (!key) return undefined;
    const hit = answers.get(key) ?? readStored(key);
    if (hit && !answers.has(key)) answers.set(key, hit);
    return hit?.messageId;
  };
  const [id, setId] = useState<string | null | undefined>(known);
  useWatchEffect(() => {
    if (!key || !session || !line) return;
    const update = () => setId(known());
    const set = listeners.get(key) ?? new Set();
    set.add(update);
    listeners.set(key, set);
    if (answers.has(key)) update();
    else request(client, session, line);
    return () => {
      set.delete(update);
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [key, client]);
  return id;
}
