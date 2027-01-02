// Waiting on `codex login` for an account this machine does not hold yet
// (daemon.ts startCodexAddFlow owns the pane, this reads it).
import * as fs from "fs";
import * as path from "path";
import { deviceCodePrompt } from "@codecast/shared/contracts";
import { addCodexLogin } from "./addAccount.js";
import { summarizeLoginPaneTail } from "./agentLoginPane.js";
import { decodeCodexAuth } from "./codexAccounts.js";
import { codecastPath } from "./codecastDir.js";

/** Where that login writes, so a cancelled sign-in cannot sign this machine
 *  out. Emptied before and after each one. */
const newLoginHome = (): string => codecastPath("codex-new-login");

/** The folder, empty, for a sign-in about to start. */
export function openCodexLoginHome(): string {
  clearCodexLoginHome();
  fs.mkdirSync(newLoginHome(), { recursive: true, mode: 0o700 });
  return newLoginHome();
}

export function clearCodexLoginHome(): void {
  fs.rmSync(newLoginHome(), { recursive: true, force: true });
}

export type CodexLoginOutcome = { added: ReturnType<typeof addCodexLogin> } | { reason: string };

/** Polls until the login is in `home`, the pane ends or time runs out. Null
 *  once a newer sign-in has taken over (`current` false). `onPrompt` gets the
 *  page and code once, when `wantsPrompt`: the sign-in finishes on another device. */
export async function waitForCodexLogin(o: {
  home: string;
  wantsPrompt: boolean;
  timeoutMs: number;
  pollMs: number;
  current: () => boolean;
  readPane: () => Promise<string>;
  paneGone: () => Promise<boolean>;
  onPrompt: (prompt: NonNullable<ReturnType<typeof deviceCodePrompt>>) => void;
  add?: typeof addCodexLogin;
}): Promise<CodexLoginOutcome | null> {
  const deadline = Date.now() + o.timeoutMs;
  let pane = "";
  let prompted = !o.wantsPrompt;
  while (Date.now() < deadline) {
    await new Promise((r) => setTimeout(r, o.pollMs));
    if (!o.current()) return null;
    let gone = false;
    try {
      pane = await o.readPane();
    } catch {
      gone = await o.paneGone();
    }
    if (!o.current()) return null;
    const prompt = prompted ? null : deviceCodePrompt(pane);
    if (prompt) {
      prompted = true;
      o.onPrompt(prompt);
    }
    // Codex writes its login once, when the sign-in is through.
    let raw: string | null = null;
    try { raw = fs.readFileSync(path.join(o.home, "auth.json"), "utf-8"); } catch {}
    if (raw && decodeCodexAuth(raw).usable) {
      try {
        return { added: (o.add ?? addCodexLogin)(raw) };
      } catch (err) {
        return { reason: err instanceof Error ? err.message : String(err) };
      }
    }
    if (gone) return { reason: summarizeLoginPaneTail(pane) ?? "the sign-in window closed before completing" };
  }
  return { reason: "timed out waiting for the browser sign-in" };
}
