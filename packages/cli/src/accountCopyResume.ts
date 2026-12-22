// Resuming a Claude session on another account than it started on.
//
// Claude Code (2.1.339 and later) does not continue such a session. It offers a
// copy, which gets a new session id and shares the history with the account now
// signed in. Two things live here: answering that offer for a person who turned
// `claude_account_copy_auto` on, and recognising the copy's transcript as the
// conversation it was copied from, whoever pressed Copy.

import * as fs from "node:fs";
import * as path from "node:path";
import { createInterface } from "node:readline";
import { FLEET_GATE_ACCOUNT, readProfileIndex } from "./ccAccounts.js";
import { readFleetState } from "./ccFleetState.js";
import { defaultConfigDir } from "./config/configDir.js";
import { launchTokenLedger } from "./launchToken.js";
import { saveTitleCache, type TitleCache } from "./titleCache.js";
import { classifyTmuxLiveState } from "./tmuxPaneState.js";

const COPY_ROW = /^Copy to .+ and continue$/;
const CONTINUE_ROW = /^Continue$/;
const rowLabel = (line: string) => line.replace(/^\s*[❯›>]?\s*/, "").replace(/^\d+[.)]\s*/, "").trim();

/** The option that leads to the copy, when one of the two screens is the last
 *  thing painted. Their words higher up are history. */
function copyStep(pane: string): { row: RegExp; dialog: string } | null {
  const rows = pane.split("\n").filter((line) => line.trim());
  const footer = /^\s*enter to confirm · esc to (exit|cancel)\s*$/i.exec(rows.at(-1) ?? "")?.[1]?.toLowerCase();
  if (!footer) return null;
  const refused = footer === "exit";
  const title = refused ? /^\s*This session belongs to another account\s*$/ : /^\s*Copy this session to .+\?\s*$/;
  const row = refused ? COPY_ROW : CONTINUE_ROW;
  const from = rows.map((line) => title.test(line)).lastIndexOf(true);
  if (from < 0 || !rows.slice(from).some((line) => row.test(rowLabel(line)))) return null;
  return { row, dialog: refused ? "the other-account dialog" : "the copy-session dialog" };
}

export function isAccountCopyDialog(pane: string): boolean {
  return copyStep(pane) !== null;
}

const OWNER_WINDOW_BYTES = 1024 * 1024;

/** The account a transcript says it belongs to: its last `session-owner` row. */
export async function sessionOwner(jsonlPath: string): Promise<string | undefined> {
  let file: fs.promises.FileHandle;
  try {
    file = await fs.promises.open(jsonlPath, "r");
  } catch {
    return undefined;
  }
  try {
    let end = (await file.stat()).size;
    let carried = "";
    while (end > 0) {
      const start = Math.max(0, end - OWNER_WINDOW_BYTES);
      const { buffer, bytesRead } = await file.read(Buffer.alloc(end - start), 0, end - start, start);
      const lines = (buffer.toString("utf8", 0, bytesRead) + carried).split("\n");
      carried = start > 0 ? lines.shift()! : "";
      for (const line of lines.reverse()) {
        if (!line.includes('"session-owner"')) continue;
        try {
          const row = JSON.parse(line);
          if (row?.type === "session-owner" && typeof row.accountUuid === "string") return row.accountUuid;
        } catch {}
      }
      end = start;
    }
  } catch {} finally {
    await file.close();
  }
  return undefined;
}

export type AccountCopyLaunch = {
  /** config.claude_account_copy_auto */
  enabled: boolean;
  sessionId: string;
  jsonlPath: string;
  /** The account the launch was put on, and the shell prefix that did it. */
  account: string | undefined;
  accountPrefix: string;
};

const FLEET_STORE_FILE = () => path.join(defaultConfigDir(), "cc-fleet.env");

/** The pane option a launch records when its command sourced the shared store
 *  (`cc-fleet.env`). A provider profile is stamped with the same account name
 *  but sources its own file, so the stamp alone says nothing. */
export const FLEET_STORE_OPTION = "@codecast_cc_fleet_store";

/** The value to record for a launch with this shell prefix. */
export const fleetStoreStamp = (accountPrefix: string) => (accountPrefix.includes(FLEET_STORE_FILE()) ? "1" : "0");

/** The saved login the launch runs on. A provider profile shares the shared
 *  store's name, so the store counts only when the launch sourced it. */
function launchedProfile({ account, accountPrefix }: AccountCopyLaunch): string | undefined {
  if (account !== FLEET_GATE_ACCOUNT) return account;
  return accountPrefix.includes(FLEET_STORE_FILE()) ? readFleetState()?.profile : undefined;
}

/** Whether codecast moved this session between two logins saved on this
 *  machine. That is all it shows: not that one person owns both, nor that both
 *  organizations may see the history. A login lent by an account pool is
 *  somebody else's, so it never counts. */
async function movedBetweenSavedLogins(launch: AccountCopyLaunch): Promise<boolean> {
  const name = launchedProfile(launch);
  const profiles = readProfileIndex().profiles;
  const to = name ? profiles[name] : undefined;
  if (!to?.uuid || to.pool_share_id) return false;
  const owner = await sessionOwner(launch.jsonlPath);
  if (!owner || owner === to.uuid) return false;
  const from = Object.values(profiles).filter((profile) => profile.uuid === owner);
  return from.length > 0 && from.every((profile) => !profile.pool_share_id);
}

/** Sessions whose copy codecast confirmed itself: evidence for `copySource`
 *  where the hooks that write a claim are off. */
const copiedHere = new Set<string>();

/** Answer the screen in `pane` towards the copy. False means nothing was
 *  pressed and the person is to be asked. `press` selects the row and reports
 *  whether it did. */
export async function answerAccountCopyDialog(
  pane: string,
  launch: AccountCopyLaunch,
  press: (isRow: (line: string) => boolean, dialog: string) => Promise<boolean>,
): Promise<boolean> {
  const step = launch.enabled ? copyStep(pane) : null;
  if (!step || !(await movedBetweenSavedLogins(launch))) return false;
  const confirming = step.row === CONTINUE_ROW;
  if (confirming) copiedHere.add(launch.sessionId);
  const pressed = await press((line) => step.row.test(rowLabel(line)), step.dialog);
  if (confirming && !pressed) copiedHere.delete(launch.sessionId);
  return pressed;
}

export const ACCOUNT_COPY_HOLD_REASON = "waiting on the other-account dialog";
const COPY_FOLLOW_HOLD_REASON = "waiting for the copied session to start";

export type AccountCopyDelivery = {
  /** The tmux session the message is about to be typed into. */
  target: string;
  /** Not a person's "send anyway": that goes in whatever the pane shows. */
  skip: boolean;
  /** config.claude_account_copy_auto */
  enabled: boolean;
  conversationId?: string;
  tmuxExec: (args: string[]) => Promise<{ stdout: string }>;
  press: (target: string, isRow: (line: string) => boolean, dialog: string) => Promise<boolean>;
  findTranscript: (sessionId: string) => Promise<{ path: string } | null>;
  follow: (filePath: string, sessionId: string, projectPath: string | undefined) => Promise<string | undefined>;
  log: (line: string) => void;
  /** The error that holds the message, showing `reason` to its sender. */
  hold: (reason: string, screen: string) => Error;
  pollMs?: number;
  waitMs?: number;
  /** How long an idle prompt on the original id, with no new transcript, must last to end the wait. */
  settleMs?: number;
};

const CAPTURE = (target: string) => ["capture-pane", "-p", "-J", "-t", target, "-S", "-80"];
const PANE_FACTS = `#{@codecast_session_id}\t#{@codecast_cc_account}\t#{@codecast_project_path}\t#{${FLEET_STORE_OPTION}}`;
/** Whether the bottom of the pane is a prompt that takes input, with no dialog on it. */
const promptIdle = (pane: string) =>
  !isAccountCopyDialog(pane) && classifyTmuxLiveState(pane.trimEnd().split("\n").slice(-25).join("\n")) === "idle";
const pause = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

/** A message about to go into a pane that already shows the other-account
 *  dialog. With the setting on and the same gate as a resume (logins saved,
 *  not a fork) the dialog is answered and the copy followed first, so the
 *  message lands in the copy under its new id. With the setting off the
 *  message is held with a reason its sender can read. Anything else is left to
 *  the usual guard against a dialog nobody answered. */
export async function settleAccountCopyDialog(d: AccountCopyDelivery): Promise<void> {
  if (d.skip) return;
  const pollMs = d.pollMs ?? 250;
  const capture = async () => (await d.tmuxExec(CAPTURE(d.target)).catch(() => ({ stdout: "" }))).stdout;
  const facts = async () => (await d.tmuxExec(["display-message", "-p", "-t", d.target, PANE_FACTS]).catch(() => ({ stdout: "" }))).stdout.replace(/\n$/, "").split("\t");
  const screen = await capture();
  if (!isAccountCopyDialog(screen)) return;
  const short = d.target;
  if (!d.enabled) {
    d.log(`Delivery to ${short} is held: the pane shows the other-account dialog and claude_account_copy_auto is off`);
    throw d.hold(ACCOUNT_COPY_HOLD_REASON, screen);
  }
  const [sessionId, account, projectPath, fleetStore] = await facts();
  const transcript = sessionId ? await d.findTranscript(sessionId) : null;
  if (!sessionId || !transcript) {
    d.log(`Delivery to ${short}: the other-account dialog is up, and the session has no transcript here (a fork or an unknown session), so it is left to be answered by a person`);
    return;
  }
  const launch: AccountCopyLaunch = {
    enabled: true, sessionId, jsonlPath: transcript.path, account: account || undefined,
    // Only a launch recorded as having sourced the shared store counts; an unrecorded one presses nothing.
    accountPrefix: account === FLEET_GATE_ACCOUNT && fleetStore === "1" ? FLEET_STORE_FILE() : "",
  };
  const dir = path.dirname(transcript.path);
  const transcripts = async () => (await fs.promises.readdir(dir).catch(() => [] as string[])).filter((name) => name.endsWith(".jsonl"));
  const before = new Set(await transcripts());
  const startedAt = Date.now();
  let pane = screen;
  for (let presses = 0; isAccountCopyDialog(pane) && presses < 3; presses++) {
    if (!(await answerAccountCopyDialog(pane, launch, (isRow, dialog) => d.press(d.target, isRow, dialog)))) {
      d.log(`Delivery to ${short}: the other-account dialog is up and was not answered (logins not both saved here, or the session was not moved between them)`);
      return;
    }
    d.log(`Delivery to ${short}: answered the other-account dialog before the message`);
    const answered = pane;
    for (const until = Date.now() + (d.waitMs ?? 10_000); ; await pause(pollMs)) {
      pane = await capture();
      if (pane !== answered || Date.now() >= until) break;
    }
  }
  if (isAccountCopyDialog(pane)) throw d.hold(ACCOUNT_COPY_HOLD_REASON, pane);
  let quietSince: number | undefined;
  for (const until = Date.now() + (d.waitMs ?? 10_000); ; await pause(pollMs)) {
    const [paneSession] = await facts();
    if ((paneSession || sessionId) !== sessionId) return;
    const files = await transcripts();
    for (const name of files) {
      if (name === `${sessionId}.jsonl`) continue;
      const file = path.join(dir, name);
      if ((await fs.promises.stat(file).catch(() => null))?.mtimeMs! < startedAt - 2_000) continue;
      if (await d.follow(file, name.slice(0, -".jsonl".length), projectPath || undefined)) {
        d.log(`Delivery to ${short}: followed the copy ${name.slice(0, 8)} of ${sessionId.slice(0, 8)}`);
        return;
      }
    }
    // Claude can also carry on under the same id, and then there is no copy to wait for.
    pane = await capture();
    const carriedOn = paneSession === sessionId && files.includes(`${sessionId}.jsonl`) && files.every((name) => before.has(name)) && promptIdle(pane);
    quietSince = carriedOn ? (quietSince ?? Date.now()) : undefined;
    const expired = Date.now() >= until;
    if (quietSince !== undefined && (expired || Date.now() - quietSince >= (d.settleMs ?? 2_000))) {
      d.log(`Delivery to ${short}: ${sessionId.slice(0, 8)} carried on under its own id; the message goes in`);
      return;
    }
    if (expired) break;
  }
  d.log(`Delivery to ${short}: the copy of ${sessionId.slice(0, 8)} was not followed in time; the message waits`);
  throw d.hold(COPY_FOLLOW_HOLD_REASON, pane);
}

/** The session a transcript's first message was copied from. */
async function copiedFrom(filePath: string): Promise<string | undefined> {
  const input = fs.createReadStream(filePath, { encoding: "utf8" });
  try {
    for await (const line of createInterface({ input, crlfDelay: Infinity })) {
      let row: { type?: unknown; forkedFrom?: { sessionId?: unknown } } | null;
      try { row = JSON.parse(line); } catch { continue; }
      if (row?.type !== "user" && row?.type !== "assistant") continue;
      const from = row.forkedFrom?.sessionId;
      return typeof from === "string" ? from : undefined;
    }
  } catch {} finally {
    input.destroy();
  }
  return undefined;
}

const CLAIM_WAIT_MS = 3_000;

/** The launch token the session's own SessionStart hook reported. The hook and
 *  the transcript race, so a missing claim is waited for. */
async function claimedToken(sessionId: string): Promise<string | undefined> {
  const file = path.join(defaultConfigDir(), "session-registry", `${sessionId}.json`);
  for (const until = Date.now() + CLAIM_WAIT_MS; ; await new Promise((resolve) => setTimeout(resolve, 200))) {
    try {
      const token = JSON.parse(await fs.promises.readFile(file, "utf8"))?.launch_token;
      return typeof token === "string" ? token : "";
    } catch {}
    if (Date.now() >= until) return undefined;
  }
}

export type AccountCopyFollow = {
  conversations: Record<string, string>;
  titles: TitleCache;
  /** The tmux session codecast runs a session in. */
  paneOf: (sessionId: string) => string | undefined;
  /** Put the conversation and its pane under the copy's id. */
  rebind: (from: string, conversationId: string, pane: string) => void;
};

/** The conversation a new transcript continues, when it is the copy Claude made
 *  in codecast's own pane to change account. A `/branch` keeps its account and
 *  a copy made in someone's own terminal leaves the pane alone, so both stay
 *  conversations of their own. */
export async function followAccountCopy(filePath: string, sessionId: string, deps: AccountCopyFollow): Promise<string | undefined> {
  const from = await copiedFrom(filePath);
  const conversationId = from && deps.conversations[from];
  const pane = from && deps.paneOf(from);
  if (!conversationId || !pane) return undefined;
  const [was, now] = await Promise.all([sessionOwner(path.join(path.dirname(filePath), `${from}.jsonl`)), sessionOwner(filePath)]);
  if (!was || !now || was === now) return undefined;
  const token = await claimedToken(sessionId);
  if (token === undefined ? !copiedHere.has(from) : !token || launchTokenLedger().currentToken(pane) !== token) return undefined;
  // The awaits above let another caller follow the same copy first.
  if (deps.paneOf(from) !== pane || deps.conversations[from] !== conversationId) return undefined;
  copiedHere.delete(from);
  deps.rebind(from, conversationId, pane);
  deps.titles[sessionId] = deps.titles[from] ?? "";
  saveTitleCache(deps.titles);
  return conversationId;
}

const COPY_SUFFIX = / \(Branch(?: \d+)?\)$/;

/** The title Claude gives a copy is the thread's own plus " (Branch)". The
 *  thread keeps the one it has; `known` is "" for a thread codecast had none for. */
export function isCopyTitle(known: string | undefined, title: string): boolean {
  if (known === undefined || !COPY_SUFFIX.test(title)) return false;
  return known === "" || known.replace(COPY_SUFFIX, "") === title.replace(COPY_SUFFIX, "");
}
