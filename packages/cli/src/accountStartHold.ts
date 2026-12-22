/**
 * A new spawn that names an account is refused when the account cannot be used here (startAccountProblem). The refusal
 * ends its start_session, but the spawn's first message is still waiting: a delivery that finds no session starts one
 * itself, and only the start_session said the account was required, so it came up on the machine's default login.
 *
 * So a refused start is remembered, and a delivery holds the message for as long as the account still cannot be used.
 * A later start that goes ahead forgets it: a restarted session falls back to the default login and comes up.
 */
import * as fs from "node:fs";
import * as path from "node:path";
import { pinnedAccountProblem } from "./ccAccounts.js";
import { codecastPath } from "./codecastDir.js";
import { writeFileAtomic } from "./fsAtomic.js";

/** A refusal this old no longer holds its conversation. */
const KEEP_MS = 30 * 86_400_000;

/** This daemon's own answers, for when the file cannot be written. Null: a later start went ahead. */
const recorded = new Map<string, string | null>();

type Refused = Record<string, { account: string; at: number }>;

function refusedFile(): string {
  return codecastPath("refused-account-starts.json");
}

function readRefused(): Refused {
  try {
    const raw = JSON.parse(fs.readFileSync(refusedFile(), "utf-8"));
    return raw && typeof raw === "object" && !Array.isArray(raw) ? (raw as Refused) : {};
  } catch {
    return {};
  }
}

/** Remember the account `conversationId`'s start was refused for, or null once a start of it goes ahead. */
export function recordAccountStart(conversationId: string, refusedAccount: string | null, now = Date.now()): void {
  const refused = readRefused();
  if (!refusedAccount && !recorded.get(conversationId) && !refused[conversationId]) return;
  recorded.set(conversationId, refusedAccount);
  const kept = Object.fromEntries(Object.entries(refused).filter(([id, r]) => id !== conversationId && r && now - r.at < KEEP_MS));
  if (refusedAccount) kept[conversationId] = { account: refusedAccount, at: now };
  try {
    fs.mkdirSync(path.dirname(refusedFile()), { recursive: true });
    writeFileAtomic(refusedFile(), JSON.stringify(kept));
  } catch {
    // Held in memory until this daemon restarts.
  }
}

/** Why a delivery may not start `conversationId` here: its start was refused for an account that still cannot be used. */
export function accountStartHold(conversationId: string): string | null {
  const known = recorded.get(conversationId);
  const account = known === undefined ? readRefused()[conversationId]?.account : known;
  return account ? pinnedAccountProblem(account) : null;
}
