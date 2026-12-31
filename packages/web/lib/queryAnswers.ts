// Writing and reading the store's `queryAnswers` (hooks/useStoredQuery is the
// hook over it, hooks/useAddressedPrefetch fills it ahead of a click). Leaf of
// both apps' bundles: relative imports only.
import { getFunctionName, type FunctionReference } from "convex/server";
import { convexToJson, type Value } from "convex/values";
import { noteEvictedRows } from "../store/idbCollectionDiff";
import { useInboxStore } from "../store/inboxStore";
import { cachedAt } from "./detailRows";
import { whenInputQuiet } from "./inputQuiet";

export type QueryAnswerRow = { _id: string; value: unknown; _cachedAt: number };

/** An answer longer than this as JSON stays in the subscription only: the store is held in memory and read at boot. */
export const MAX_ANSWER_CHARS = 200_000;
/** The first answer to a question lands about at once; a newer one for an answer already held waits, so a row that
 *  moves with every message of a working session costs one store write per window, not one per push. */
export const FIRST_ANSWER_MS = 250;
export const NEWER_ANSWER_MS = 10_000;
const TYPING_MAX_DEFER_MS = 1500;

/** The workspace this window is in, as an answer is filed under it: a query that takes no workspace answers for the
 *  active one, and one workspace's answer must never paint in another. */
export const answerScope = (s: { clientState: { ui?: { active_team_id?: string | null } } }): string => String(s.clientState.ui?.active_team_id || "personal");

export function answerKey(scope: string, query: FunctionReference<"query">, args: Record<string, unknown>): string {
  return `${scope}|${getFunctionName(query)}:${JSON.stringify(convexToJson(args as Record<string, Value>))}`;
}

type AnswerState = { queryAnswers?: Record<string, unknown> };

/** Moves at every account change and sign-out, on web and phone (inboxStore's clearProtectedInboxMemory). What was read
 *  before a move belongs to the account left behind and must neither paint nor be written after it. */
export const answerEpoch = (): number => useInboxStore.getState().syncLogFloorEpoch;

const waitingAnswers = new Map<string, unknown>();
let waitingEpoch: number | undefined;
function waitingNow(): Map<string, unknown> {
  const epoch = answerEpoch();
  if (epoch !== waitingEpoch) {
    waitingAnswers.clear();
    waitingEpoch = epoch;
  }
  return waitingAnswers;
}

/** A key that opens something (a share link's token, an invite code, an installed page's gate) is never written to the
 *  cache, neither in an answer nor in the arguments that name it. Quotes inside a text are escaped in JSON, so words
 *  about a token do not match. */
const HOLDS_CREDENTIAL = /"(?:share_token|invite_code|api_token|identity_token|access_token|refresh_token|token|secret|password|k|e|m)":"/;

function storedAnswer(key: string, s: AnswerState = useInboxStore.getState()): unknown {
  return (s.queryAnswers as Record<string, QueryAnswerRow> | undefined)?.[key]?.value;
}

/** The newest answer to a question this window has had: one still waiting for its store write, else the stored one. */
export function heldAnswer(key: string, s?: AnswerState): unknown {
  const waiting = waitingNow();
  return waiting.has(key) ? waiting.get(key) : storedAnswer(key, s);
}

let timer: ReturnType<typeof setTimeout> | null = null;
let dueAt = 0;

/** Keep an answer. Answers gather and land in one store write (see the two waits above). */
export function keepAnswer(key: string, value: unknown): void {
  if (HOLDS_CREDENTIAL.test(key)) return;
  waitingNow().set(key, value);
  const due = Date.now() + (storedAnswer(key) === undefined ? FIRST_ANSWER_MS : NEWER_ANSWER_MS);
  if (timer !== null) {
    if (dueAt <= due) return;
    clearTimeout(timer);
  }
  dueAt = due;
  timer = setTimeout(() => {
    timer = null;
    whenInputQuiet(flushAnswers, TYPING_MAX_DEFER_MS);
  }, due - Date.now());
}

export function flushAnswers(): void {
  const waiting = waitingNow();
  if (!waiting.size) return;
  const held = (useInboxStore.getState().queryAnswers ?? {}) as Record<string, QueryAnswerRow>;
  const now = Date.now();
  const rows: QueryAnswerRow[] = [];
  const unfit: string[] = [];
  for (const [key, value] of waiting) {
    if (value === held[key]?.value) continue;
    if (fits(value)) rows.push({ _id: key, value, _cachedAt: cachedAt(held[key], now) });
    else if (held[key]) unfit.push(key);
  }
  waiting.clear();
  if (rows.length) useInboxStore.getState().syncTable("queryAnswers", rows);
  dropRows(unfit);
}

/** The server answered that there is nothing here for this viewer: the held answer goes, from disk too. */
export function dropAnswer(key: string): void {
  waitingNow().delete(key);
  if (storedAnswer(key) !== undefined) dropRows([key]);
}

function dropRows(keys: string[]): void {
  if (!keys.length) return;
  noteEvictedRows("queryAnswers", keys);
  useInboxStore.getState().dropRows("queryAnswers", keys);
}

function fits(value: unknown): boolean {
  try {
    const json = JSON.stringify(value);
    return json.length <= MAX_ANSWER_CHARS && !HOLDS_CREDENTIAL.test(json);
  } catch {
    return false; // a bigint or bytes, which the cache cannot hold as they are
  }
}
