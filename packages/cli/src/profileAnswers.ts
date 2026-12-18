// What this machine last heard the server say about a conversation's profile,
// for one client. The server row is the record: it is read (strictly) at every
// launch, and each answer it gives is kept in a memo file (a profile, or none)
// and, for none, in process. A row that cannot be read falls back to what this
// machine last heard, and with nothing throws the client's lookup error: a
// failed read (an expired login included) never turns a profile session into a
// default login one, and never stops a session known to have no profile.

import * as fs from "fs";
import * as path from "path";
import { atomicWriteFile } from "./atomicWrite.js";
import { defaultConfigDir } from "./config/configDir.js";

/** A session's profile: its id, and the profile model picked at create. */
export type ProfileChoice = { id: string; model?: string };

/** The server calls a profile read needs, as SyncService has them. `strict`
 *  makes a read that failed throw, instead of answering null as a conversation
 *  without a row. */
export type ProfileServer<Row> = {
  getProjectInfo?: (conversationId: string, opts?: { strict?: boolean }) => Promise<Row | null>;
  setSessionError?: (conversationId: string, error?: string) => Promise<void>;
} | null | undefined;

const MEMO_LIMIT = 500;

export interface ProfileAnswers<Row> {
  /** Every answer, from a row read or from the profile a start_session or
   *  resume carries, goes through here. */
  record(server: ProfileServer<Row>, conversationId: string, answer: ProfileChoice | null): void;
  /** The profile a conversation runs under, or null. `known` is a row a caller
   *  already read: null when the server has none, undefined (or left out) when
   *  it could not be read, which asks again. */
  conversationProfile(server: ProfileServer<Row>, conversationId: string | undefined, known?: Row | null): Promise<ProfileChoice | null>;
}

export function createProfileAnswers<Row>(opts: {
  memoFile: string;
  /** The profile a server row holds, or null for none. */
  fromRow(row: Row): ProfileChoice | null;
  /** Thrown when the server cannot be read and this machine has no record. */
  lookupError(): Error;
}): ProfileAnswers<Row> {
  const memoPath = (): string => path.join(defaultConfigDir(), opts.memoFile);

  /** What this machine last heard the server say per conversation: its profile,
   *  or null for none. Absent means never asked. */
  const readMemo = (): Record<string, ProfileChoice | null> => {
    try {
      const parsed = JSON.parse(fs.readFileSync(memoPath(), "utf8"));
      return parsed && typeof parsed === "object" ? parsed : {};
    } catch {
      return {};
    }
  };

  /** Written only when the entry changes, so a steady state writes nothing. */
  const remember = (conversationId: string, choice: ProfileChoice | null): void => {
    const { [conversationId]: old, ...rest } = readMemo();
    const next = choice && { id: choice.id, ...(choice.model ? { model: choice.model } : {}) };
    if (old !== undefined && JSON.stringify(old) === JSON.stringify(next)) return;
    const entries = [...Object.entries(rest), [conversationId, next] as const].slice(-MEMO_LIMIT);
    fs.mkdirSync(defaultConfigDir(), { recursive: true });
    atomicWriteFile(memoPath(), JSON.stringify(Object.fromEntries(entries)), { mode: 0o600 });
  };

  // A conversation can gain or lose a profile after it launches (the
  // new-session picker reconfigures a blank session) and a command that told
  // this machine can expire or go to another machine, so the memo and
  // `unprofiled` (none, in process) can be stale. They answer only when the
  // server row cannot be read.
  const unprofiled = new WeakMap<object, Set<string>>();

  const record: ProfileAnswers<Row>["record"] = (server, conversationId, answer) => {
    remember(conversationId, answer);
    if (!server) return;
    const none = unprofiled.get(server) ?? new Set<string>();
    if (answer) none.delete(conversationId);
    else none.add(conversationId);
    unprofiled.set(server, none);
  };

  const conversationProfile: ProfileAnswers<Row>["conversationProfile"] = async (server, conversationId, known) => {
    if (!conversationId) return null;
    const memo = readMemo()[conversationId];
    let row: Row | null = known ?? null;
    let failed = false;
    if (known === undefined && server?.getProjectInfo) {
      try {
        row = await server.getProjectInfo(conversationId, { strict: true });
      } catch {
        failed = true;
      }
    }
    if (!row) {
      if (!failed) return memo ?? null;
      if (server && unprofiled.get(server)?.has(conversationId)) return null;
      if (memo !== undefined) return memo;
      throw opts.lookupError();
    }
    const answer = opts.fromRow(row);
    record(server, conversationId, answer);
    return answer;
  };

  return { record, conversationProfile };
}
