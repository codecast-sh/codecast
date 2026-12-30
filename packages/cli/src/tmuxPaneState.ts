/**
 * What a tmux pane is showing: the agent's live state read from its text
 * (idle, busy, a dialog, a bare shell), and the detectors for the dialogs
 * agents raise on their own before or between turns.
 */

import { isClaudeAutoContinueLine, localAgentClient } from "@codecast/shared/contracts";
import type { AgentClientId, LivenessVerdict } from "@codecast/shared/contracts";
import { isAntigravityLoginScreen, isCursorLoginScreen } from "./agentLoginScreens.js";
import { CLAUDE_COMPOSER_SCROLLED_ABOVE, CLAUDE_COMPOSER_SCROLLED_BELOW, COMPOSER_CARET_ROW, isComposerRow, isMenuFooterRow, isTitledRule, limitDialogOnPane, parseSelectDialog } from "./interactivePrompt.js";

// Codex's working-directory picker, as the TUI renders it (0.153):
//
//   Choose working directory to resume this session
//     Session = latest cwd recorded in the resumed session
//     Current = your current working directory
//   › 1. Use session directory (/Users/ashot/src/codecast)
//     2. Use current directory (/)
//     3. Always use session directory
//     4. Always use current directory
//     Press enter to continue
//
// parseInteractivePrompt reads the two "=" lines as the question; the
// classifier's live region (a five-line tail when no separators are on screen)
// holds only the option rows. Both shapes are matched, so the same test serves
// the scraped card path and the live-region classifier.
const RESUME_CWD_PICKER_RE = /latest cwd recorded in the resumed session|Choose working directory to resume|Use session directory \(|Always use (?:session|current) directory/i;
export function isResumeCwdPicker(text: string): boolean {
  return RESUME_CWD_PICKER_RE.test(text);
}

// Codex's first-launch trust dialog, recognised from what it renders (verified
// against codex 0.153.4 in an untrusted directory):
//
//   > You are in /private/tmp/…/untrusted-project
//     Do you trust the contents of this directory? …
//   › 1. Yes, continue
//     2. No, quit
//     Press enter to continue
//
// Matched on the OPTION WORDING, not on the question: the injection path only
// ever sees the live region, the last few lines below the box separators, and
// codex renders the question five lines above the options. The
// "Yes, continue"/"No, quit" pair is codex's own trust wording — the update
// menu offers "Update now"/"Skip", and an AskUserQuestion menu the agent raised
// does not offer to quit — so the pair cannot claim another menu.
//
// Why one function and not a regex per caller: the two paths that meet this
// dialog (classifyTmuxLiveState mid-delivery, classifyStartedPane at launch)
// each carried their own trust patterns, and the launch one knew only claude's
// wording, so a cold codex pane in an untrusted directory classified "booting"
// for its whole 120s budget and never bound (ct-49609, ct-49749).
//
// 0.169 reworded it, and asks once the first message is submitted (ct-117244):
//
//   › 1. Trust and continue
//     2. Back to Agent Command Center
//     enter continue · esc back
//
// Matched on the row that trusts and codex's own footer: the other row names
// wherever this launch came from.
export function isCodexTrustDialog(text: string): boolean {
  if (/^[^\S\n]*(?:[›❯>][^\S\n]*)?\d+[.)][^\S\n]*Trust and continue[^\S\n]*$/im.test(text)
    && /^[^\S\n]*enter continue · esc \w+[^\S\n]*$/im.test(text)) return true;
  return /^[^\S\n]*(?:[›❯>][^\S\n]*)?\d+[.)][^\S\n]*Yes,\s*continue\b/im.test(text)
    && /^[^\S\n]*(?:[›❯>][^\S\n]*)?\d+[.)][^\S\n]*No,\s*quit\b/im.test(text);
}

// Claude Code's one-time warning when it starts with
// --dangerously-skip-permissions on a machine that never accepted it:
//
//   WARNING: Claude Code running in Bypass Permissions mode
//   ❯ No, exit
//     Yes, I accept
//   Enter to confirm · Esc to cancel
//
// It is the trust dialog's shape: "No, exit" is the default highlight and
// Escape is also "No, exit". Read as the Rewind modal its footer resembles, the
// Escape we sent quit every session a fresh machine launched (ct-55193). The
// launch already chose bypass mode, so accepting is what it asked for, and it is
// answered the trust dialog's way: select "Yes, I accept", then confirm.
// `stillPainted` asks whether it is the dialog the pane is showing now, its
// footer the last thing under the options: its words higher up are history.
export function isClaudeBypassWarning(text: string, stillPainted = false): boolean {
  const rows = text.split("\n").filter((line) => line.trim());
  if (stillPainted && !(/Yes,\s*I accept/i.test(rows.at(-2) ?? "") && /Enter to confirm/i.test(rows.at(-1) ?? ""))) return false;
  return /running in Bypass Permissions mode/i.test(text) && /^[^\S\n]*[❯›>]?[^\S\n]*(?:\d+[.)][^\S\n]*)?Yes,\s*I accept\b/im.test(text);
}

// Claude Code's one-time offer to make auto mode the default (2.1.356):
//
//   Make auto mode your default permission mode?
//   Auto mode lets Claude handle permission prompts automatically. …
//   ❯ Yes, set auto mode as my default permission mode
//     No, keep bypass permissions
//   enter to confirm · esc to decline
//
// claudeOnboarding.ts declines it before launch; this finds one already open
// when the daemon starts. The whole question, both options and the footer must
// be the last rows painted: the same words quoted in a conversation, or an
// offer worded for another mode, are not it. Rows are trimmed and compared
// whole, so a blank-heavy pane costs one pass.
export const CLAUDE_KEEP_BYPASS_OPTION = "No, keep bypass permissions";
export function isClaudeAutoDefaultOffer(text: string): boolean {
  const rows = text.split("\n").map((line) => line.trim()).filter(Boolean).map((row) => (row.startsWith("❯") ? row.slice(1).trim() : row));
  return rows.at(-1) === "enter to confirm · esc to decline"
    && rows.at(-2) === CLAUDE_KEEP_BYPASS_OPTION
    && rows.at(-3) === "Yes, set auto mode as my default permission mode"
    && rows.slice(-12, -3).includes("Make auto mode your default permission mode?");
}

// Claude Code's idle-resume dialog ("This conversation has been inactive for
// … Resume / Start a new conversation"). CLAUDE_CODE_RESUME_* does not silence it.
export function isClaudeIdleResumeDialog(text: string): boolean {
  return /has been inactive for\b/i.test(text) && /^[^\S\n]*[❯›>]?[^\S\n]*(?:\d+[.)][^\S\n]*)?Start a new conversation\b/im.test(text);
}

// Claude Code's Rewind picker (opened by a double Escape on an empty composer).
// Its "Continue / Cancel" footer parses as a question, but nobody asked one:
// delivery cancels it with Escape. Read as a question, it held every message
// for jx7f403 for an hour (2026-11-11).
export function isClaudeRewindDialog(text: string): boolean {
  return /^\s*Rewind\s*$/m.test(text) && /❯\s*\(current\)/.test(text);
}

// What a machine wake answers there. Resume keeps the session id codecast maps
// and the history the wake was written against; the runner armed the wake.
export const MACHINE_WAKE_IDLE_RESUME_CHOICE = "Resume";

export function isIdleResumeOptionRow(line: string, label = MACHINE_WAKE_IDLE_RESUME_CHOICE): boolean {
  return line.replace(/^\s*[❯›>]?\s*/, "").replace(/^\d+[.)]\s*/, "").split(/\s{3,}/)[0].trim() === label;
}

// Codex's "Update available" menu, matched on its three option rows and a footer
// that says what Enter does. The rows held from 0.147 to 0.169; the footer went
// from "Press enter to continue" to "enter continue · esc skip" (ct-117244).
export function isCodexUpdateDialog(text: string): boolean {
  return /^[^\S\n]*(?:[›❯>][^\S\n]*)?\d+[.)][^\S\n]*Update now\b/im.test(text)
    && /^[^\S\n]*(?:[›❯>][^\S\n]*)?\d+[.)][^\S\n]*Skip[^\S\n]*$/im.test(text)
    && /^[^\S\n]*(?:[›❯>][^\S\n]*)?\d+[.)][^\S\n]*Skip until next version[^\S\n]*$/im.test(text)
    && /\benter (?:to )?continue\b/i.test(text);
}

// Grok 1.0.30 first-launch folder-trust dialog, verified against a live pane in
// an untrusted directory (jx702ea, 2026-09-16):
//
//   Do you trust the contents of this directory?
//   /Users/ashot/src/mail
//   Grok Build may run or modify contents in this directory,
//   posing security risks.
//   Yes, proceed                 y
//   No, quit                     n
//   …~30 blank rows…
//   Grok Build  1.0.30 [stable]
//
// Unlike Claude (numbered, cursor on "No, exit") and Codex (numbered
// "Yes, continue"/"No, quit"), grok has no cursor glyph and answers with y/n.
// The question sits in the middle of a full-screen pane, so extractTmuxLiveRegion
// (a 5-line tail when there are no box separators) sees only the footer. Match
// the option pair against the WHOLE pane. "Yes, proceed" is grok's wording —
// Codex says "Yes, continue" — so the two dialogs cannot claim each other.
export function isGrokTrustDialog(text: string): boolean {
  return /Yes,\s*proceed\b[^\n]*\by\b/i.test(text)
    && /No,\s*quit\b[^\n]*\bn\b/i.test(text);
}

// agy's first launch in a folder it has not trusted: "Do you trust the contents
// of this project?" over "> Yes, I trust this folder" / "No, exit", with a
// "↑/↓ Navigate · enter Confirm" footer. "Yes" is preselected, so the shared
// highlight walker in acceptTrustPrompt confirms it. The daemon writes the
// folder into agy's trustedWorkspaces before launch (antigravityLocal.ts), so
// this is the fallback. Answered, the dialog is cleared off the pane.
export function isAntigravityTrustDialog(text: string): boolean {
  return /Do you trust the contents of this project\?/.test(text) && /Yes, I trust this folder/.test(text);
}

// cursor-agent's first launch in a directory: "Workspace Trust Required" over
// "[a] Trust this workspace" / "[q] Quit". The TUI names `a` as the grant key.
// The answered box stays in the pane's history under the composer, so only a
// dialog with nothing painted after its options is live.
export function isCursorTrustDialog(text: string): boolean {
  const at = text.search(/\[a\]\s*Trust this workspace/i);
  if (at < 0 || !/Workspace Trust Required/i.test(text.slice(0, at))) return false;
  const after = text.slice(at);
  return !/Trusting workspace|Cursor Agent|→ /.test(after.slice(after.search(/\[q\]\s*Quit/i) + 1));
}

// Codex's signed-out screen, drawn when its login can no longer refresh
// (codex 0.167/0.169, MacBook-Pro-2, 2026-11-14):
//
//     Choose how you want to use Codex.
//   > 1. Sign in with ChatGPT
//     2. Sign in with Device Code
//     3. Sign in another way
//     Press enter to continue
//
// Same shape as the update menu (numbered rows, a cursor, the same footer), so
// it read as that menu or as a question for a person, and every message waited
// behind a card whose answer starts a browser login on another machine. The
// machine has to log codex in; nothing typed into this pane can.
export function isCodexLoginScreen(text: string): boolean {
  return /^[^\S\n]*(?:[›❯>][^\S\n]*)?\d+[.)][^\S\n]*Sign in with (?:ChatGPT|Device Code)\b/im.test(text)
    && /Press enter to continue|Sign in another way|Provide your own API key/i.test(text);
}

// Grok's device-code sign-in, drawn when its stored login is gone (grok 1.0.88
// empties ~/.grok/auth.json after a revoked refresh token, jx71x5f 2026-11-18):
//
//   Approve in your browser to finish signing in.
//                     DBHE-S5FR
//   Make sure your browser shows this code.
//   ...
//   Waiting for approval…
export function isGrokLoginScreen(text: string): boolean {
  return /Approve in your browser to finish signing in/i.test(text);
}

/** Which agent's own login screen the pane shows, or null. */
export function agentAtLoginScreen(text: string): "cursor" | "codex" | "grok" | "antigravity" | null {
  if (isCursorLoginScreen(text)) return "cursor";
  if (isCodexLoginScreen(text)) return "codex";
  if (isGrokLoginScreen(text)) return "grok";
  if (isAntigravityLoginScreen(text)) return "antigravity";
  return null;
}

// The agent's own login screen, whichever agent draws it.
export function isAgentLoginScreen(text: string): boolean {
  return agentAtLoginScreen(text) !== null;
}

// How many tmux history rows a grok classifier must see to reach the y/n
// options above the footer. A 25-line capture of the live pane in jx702ea
// held only padding + "Grok Build  1.0.30 [stable]".
export const GROK_TRUST_PANE_CAPTURE_LINES = 80;

// Claude Code's first-run setup (claudeOnboarding.ts seeds the config that skips it).
/**
 * Claude Code's first-run theme step, as the last thing the pane painted: its
 * heading on a row of its own, then the "/theme" row and a theme option under a
 * ❯, no composer rule (a run of ─) after it, and its own last row at the bottom.
 * Anchored that way because a relaunch closes the pane, and a live session can
 * quote the whole picker in its transcript or its input box. Every such pane
 * ends in a composer or a footer instead; Codex draws no rule, so the last row
 * is what tells there. The picker's own rules are dashed (╌).
 */
const CLAUDE_ONBOARDING_HEADING = /^ {0,2}Choose the text style that looks best with your terminal *$/im;
const CLAUDE_ONBOARDING_LAST_ROW = /^ {0,3}(?:↑\/↓ to navigate · enter to continue\b.*|Syntax theme: .*|╌{8,} *)$/;
export function isClaudeOnboardingScreen(pane: string): boolean {
  const at = pane.search(CLAUDE_ONBOARDING_HEADING);
  if (at < 0) return false;
  const after = pane.slice(at);
  return /To change this later, run \/theme/i.test(after)
    && /^\s*❯\s*(?:✔\s*)?(?:Auto \(match terminal\)|(?:Dark|Light) mode)/m.test(after)
    && !/─{8,}/.test(after)
    && CLAUDE_ONBOARDING_LAST_ROW.test(after.trimEnd().split("\n").at(-1) ?? "");
}

export const CLAUDE_ONBOARDING_HOLD_REASON = "Claude Code is showing its first-run setup on this machine";

/** The unknown-state message a pane on the setup screen fails with; the delivery layer rebuilds on it at once. */
export const ONBOARDING_PANE_ERROR = "AGENT_UNKNOWN_STATE: Claude Code first-run setup on screen";

// Relaunches into the setup screen are bounded: once the config holds the keys,
// a fresh Claude Code skips setup, so one that draws it again reads a config we
// did not find, and relaunching more would loop. Then the message is held.
const RELAUNCH_CAP = 3;
const RELAUNCH_WINDOW_MS = 10 * 60_000;
const relaunches = new Map<string, number[]>();

/** Record a relaunch for `sessionId`; false once the cap is spent inside the window. */
export function noteOnboardingRelaunch(sessionId: string, now = Date.now(), store = relaunches): boolean {
  const recent = (store.get(sessionId) ?? []).filter((t) => now - t < RELAUNCH_WINDOW_MS);
  if (recent.length >= RELAUNCH_CAP) { store.set(sessionId, recent); return false; }
  store.set(sessionId, [...recent, now]);
  return true;
}

export type TmuxLiveState =
  | "idle"          // empty input prompt — safe to paste
  | "busy"          // spinner / "esc to interrupt" — wait
  | "starting"      // composer painted but the TUI is still booting — wait, send nothing
  | "interrupted"   // "What should Claude do instead?" dialog — Escape to clear
  | "rewind"        // Rewind/Restore modal — Escape to cancel (NEVER Enter, that rewinds)
  | "trust"         // workspace "Quick safety check" prompt — Enter accepts ("Yes, I trust" is preselected)
  | "warning"       // dismissable banner — Enter to ack
  | "update_menu"   // agent's own "Update available" menu — Escape (Enter would RUN the update)
  | "limit_dialog"  // usage/spend limit dialog — Escape (its options are billing actions and a day-long wait)
  | "offer_dialog"  // agent's own suggestion ("esc not now") — Escape declines it (Enter would accept a settings change)
  | "cwd_picker"    // Codex resume "Choose working directory" picker — answered by answerResumeCwdPicker
  | "onboarding"    // Claude Code's first-run setup (theme picker) — seed the config and relaunch, never type into it
  | "signed_out"    // the agent's own login splash — hold, press nothing; the machine must log in
  | "menu"          // a select dialog (parseSelectDialog) or a numbered dialog with its cursor on an option — only a card answer moves it; press nothing, hold delivery
  | "exited"        // bare shell, agent has exited — abort
  | "unknown";      // anything we don't recognize — defer, do not guess

// What the pane's TEXT is allowed to say about liveness. "unknown" is a
// statement about OUR vocabulary, not about the pane — text classification is a
// positive whitelist and can never be complete — so it maps to `unverifiable`
// and authorizes nothing. Only the bare-shell shapes are an observed exit.
export function livenessFromTmuxState(state: TmuxLiveState): LivenessVerdict {
  if (state === "exited") return "exited";
  if (state === "unknown") return "unverifiable";
  return "live";
}

/** Codex is replaying a resumed session and discards what is typed. It exits from here when it finds no such session. */
export const CODEX_RESUMING_LINE = /^\s*Resuming session[.…]/mi;
/** Codex holds a submitted message in its composer until startup ends. Clearing keys delete that message, and typed text joins it. */
export function codexHoldsMessageForStartup(region: string): boolean {
  return /^\s*Waiting for startup\s*· esc cancel\s*$/.test(region.trimEnd().split("\n").at(-1) ?? "");
}

// The part of the region below its newest box-drawing separator — the last frame
// the TUI painted. A TUI that redraws its whole header (codex repaints it three
// times while a resume replays) leaves the earlier frames in the same capture, so
// a boot marker read from the whole region can belong to a frame that is already
// over. Everything else in this classifier is about the CURRENT screen, so only
// the boot marker needs this narrowing.
function newestPaintedFrame(region: string): string {
  const lines = region.split("\n");
  for (let i = lines.length - 1; i >= 0; i--) {
    if (/[─━]{20,}/.test(lines[i])) return lines.slice(i + 1).join("\n");
  }
  return region;
}

// Claude Code's running-turn status line: a cycling asterisk glyph, a verb, an
// ellipsis, then the elapsed time in parentheses. The finished form ("✻ Churned
// for 0s · done 9:52 AM") has no "… (" and does not match.
//
// The elapsed time is matched by its first unit, whatever it is: "(50s",
// "(3m 23s", "(2h 2m 38s". Spelled as minutes and seconds only, the rule went
// blind the moment a turn passed one hour, the pane read idle under its
// composer, and the pane reconcile settled a session that was mid-turn. The
// server then flipped it back to working on each synced message and the
// heartbeat settled it again, so a spawned worker's parent was told it had
// ended its turn every few minutes (ct-56131).
//
// The time need not lead the parentheses: while hooks run, their progress
// comes first ("✻ Considering… (running PreToolUse hooks… 1/2 · 36m 18s"),
// and requiring the time up front read that pane idle mid-turn (jx7f4ks).
//
// The glyph cycles, and off macOS one frame is a plain "*" where macOS draws
// ✳: a read that landed on it settled hands mid tool call on Linux.
export const CLAUDE_TURN_STATUS_LINE = /^\s*[·✢✳✶✻✽*]\s+\S[^\n]*…\s*\([^)\n]*?\b\d+[dhms]\b/m;

// The composer's top rule with the turn status line painted over it: the
// glyph, the verb and the digits replace some cells and the rule shows through
// the spaces ("✽─Jitterbugging… ───1──4──13──────…"). Claude Code leaves this
// after an idle compaction. Neither a plain rule nor a status line matches it,
// so the box read as a lone footer rule with no composer, and every message to
// the pane deferred as AGENT_UNKNOWN_STATE for four hours (2026-11-07, jx7aztd).
export const CLAUDE_OVERPAINTED_RULE = /^\s*[·✢✳✶✻✽*][─━][^\n]*[─━]{10,}\s*$/m;

// A spinner frame, or the "esc to interrupt" hint: drawn only while a turn runs.
export const TURN_SPINNER_OR_INTERRUPT = /⠋|⠙|⠹|⠸|⠼|⠴|⠦|⠧|⠇|⠏|esc to interrupt/i;

// Whether the pane shows a turn running now, by the marks only a running turn
// draws. Narrower than classifyTmuxLiveState's "busy", which also reads two
// idle shapes as busy because typing into them is safe either way: the
// overpainted rule an idle compaction leaves (for hours), and a lead squeezed
// to its teammate chip list. A slash command held for a turn's end is not
// safe either way: on those shapes it would wait for a turn that is not running.
export function claudeTurnRunningOnPane(region: string): boolean {
  return TURN_SPINNER_OR_INTERRUPT.test(region) || CLAUDE_TURN_STATUS_LINE.test(region);
}

export { CLAUDE_COMPOSER_SCROLLED_ABOVE, CLAUDE_COMPOSER_SCROLLED_BELOW };

// Claude Code's slash-command menu hangs under the composer's bottom rule and
// marks its selected row with the same ❯, indented ("  ❯ /drive   Take an ask
// …"). Read as the last glyph, the menu became the composer, and a skill whose
// description names its own command read as the payload twice, so every
// /drive sent from the app was held and given up on (2026-11-22). Such a row
// gives way to the composer's ❯ only in the menu's exact shape: the row sits
// directly under a bottom rule, and above that rule is a closed box whose ❯
// starts its line directly under the top rule. A dialog's ❯ ("Do you want to
// proceed?" / " ❯ 1. Yes") is never skipped, so the transcript's last user
// turn above it can never read as an unsent draft and draw an Enter.
const COMPOSER_RULE = /^[─━═]{3,}\s*$/;
function lineEndingAt(pane: string, newlineAt: number): string {
  return pane.slice(pane.lastIndexOf("\n", newlineAt - 1) + 1, newlineAt);
}
function skipSuggestionMenu(pane: string, glyphAt: number): number {
  if (glyphAt === -1) return -1;
  const rowStart = pane.lastIndexOf("\n", glyphAt) + 1;
  if (rowStart === 0 || !/^[ \t]+$/.test(pane.slice(rowStart, glyphAt))) return glyphAt;
  if (!COMPOSER_RULE.test(lineEndingAt(pane, rowStart - 1))) return glyphAt;
  const bottomRuleStart = pane.lastIndexOf("\n", rowStart - 2) + 1;
  const composerGlyph = Math.max(pane.lastIndexOf("❯", bottomRuleStart), pane.lastIndexOf("›", bottomRuleStart));
  if (composerGlyph <= 0 || pane[composerGlyph - 1] !== "\n") return glyphAt;
  const topRule = lineEndingAt(pane, composerGlyph - 1);
  return COMPOSER_RULE.test(topRule) || CLAUDE_OVERPAINTED_RULE.test(topRule) ? composerGlyph : glyphAt;
}

// Where the composer's text starts: after its last ❯/› glyph, or under the top
// rule of a composer scrolled past its ❯ row, whichever is lower on the pane.
// Taking the last glyph alone read the transcript's newest user turn, above the
// box, as the draft. -1 when neither is in view.
export function composerTextStart(pane: string): number {
  const glyphAt = skipSuggestionMenu(pane, Math.max(pane.lastIndexOf("❯"), pane.lastIndexOf("›")));
  let scrolledAt = -1;
  let offset = 0;
  for (const line of pane.split("\n")) {
    if (CLAUDE_COMPOSER_SCROLLED_ABOVE.test(line)) scrolledAt = offset + line.length + 1;
    offset += line.length + 1;
  }
  if (scrolledAt > glyphAt) return Math.min(scrolledAt, pane.length);
  return glyphAt === -1 ? -1 : glyphAt + 1;
}

const SGR = /\x1b\[([0-9;]*)m/g;

// A middle grey: Claude's "inactive" colour in every theme. Its typed text is
// the default foreground, or black or white, neither of which matches.
function isMiddleGrey(sgr: string): boolean {
  if (sgr === "90") return true;
  const indexed = /^38;5;(\d+)$/.exec(sgr);
  if (indexed) return +indexed[1] >= 236 && +indexed[1] <= 251;
  const rgb = /^38;2;(\d+);(\d+);(\d+)$/.exec(sgr);
  return !!rgb && rgb[1] === rgb[2] && rgb[2] === rgb[3] && +rgb[1] >= 48 && +rgb[1] <= 208;
}

// Claude Code 2.1.358 draws its prompt suggestion in grey where earlier
// versions used faint text. Read as typed, "yes, add the 100 GB" passed for a
// queued "yes" already at the prompt: delivery pressed Enter on an empty box
// for six hours and held every later message (jx7055sb, 2026-12-29). Takes a
// capture made with -e and blanks a suggestion: text that turns grey right
// after the ❯ under the composer's top rule, up to the next colour or the
// bottom rule. A pasted chip stands for real input and is kept.
export function dropGreySuggestion(pane: string): string {
  const rows = pane.split("\n");
  const plain = rows.map((row) => row.replace(SGR, ""));
  const isRule = (row: string | undefined) => /^[─━]{3}/.test(row ?? "");
  let caret = rows.length - 1;
  while (caret > 0 && !(plain[caret].startsWith("❯") && isRule(plain[caret - 1]))) caret--;
  if (caret <= 0) return pane;
  const start = /^((?:\x1b\[[0-9;]*m)*❯(?:\x1b\[[0-9;]*m)*\s*(?:\x1b\[39m)?)\x1b\[([0-9;]*)m/.exec(rows[caret]);
  if (!start || !isMiddleGrey(start[2]) || /^❯\s*\[(?:Pasted|Image)/.test(plain[caret])) return pane;
  const from = start[0].length;
  for (let i = caret; i < rows.length && !isRule(plain[i]); i++) {
    const offset = i === caret ? from : 0;
    SGR.lastIndex = offset;
    const end = SGR.exec(rows[i]);
    rows[i] = rows[i].slice(0, offset) + (end ? rows[i].slice(end.index) : "");
    if (end) break;
  }
  return rows.join("\n");
}

// True when the composer in view is scrolled past its ❯ row, so its text
// starts under an "↑ N more" rule and the start of the draft is off the screen.
export function composerScrolledPastCaret(pane: string): boolean {
  const start = composerTextStart(pane);
  if (start === -1) return false;
  const above = pane.slice(0, start).replace(/\n$/, "");
  return CLAUDE_COMPOSER_SCROLLED_ABOVE.test(above.slice(above.lastIndexOf("\n") + 1));
}

// Claude Code's teammate panel: the chip list (⏺ main, ◯ name · state, "↓ N
// more") a lead draws under its footer while it has background agents. A
// panel signature (⏺ main, a second chip, or the overflow marker) keeps one
// stray ◯ line from claiming the pane. An idle lead showing it still holds
// agents in its process, which a teardown of the pane would kill mid-work.
export function backgroundAgentPanelOnPane(text: string): boolean {
  const chipLines = text.split("\n").filter((l) => /^\s*◯\s+\S+/.test(l)).length;
  return chipLines >= 2 || (chipLines >= 1 && /(?:^\s*⏺\s+main\s*$|↓\s*\d+\s*more)/m.test(text));
}

// Classifies the live region only. Ordering matters: more-specific dialogs are
// matched before more-general ones (e.g. Rewind contains "Interrupted" in its option
// list, so check Rewind first). Idle is a positive whitelist — never inferred from
// absence of other patterns.
export function classifyTmuxLiveState(region: string): TmuxLiveState {
  if (/Resume this session with:/i.test(region)) return "exited";
  if (/-(?:ba)?sh:.*(?:No such file|command not found)/.test(region)) return "exited";
  // First-run setup: its theme list carries a ❯ cursor the idle rule reads as a composer (claudeOnboarding.ts).
  if (isClaudeOnboardingScreen(region)) return "onboarding";
  // Why: a painted composer is not proof the TUI reads stdin. codex paints
  // "› Ask Codex to do anything" while it is still replaying a resumed session
  // ("Resuming session…", header still "model: loading"), the ›-glyph rule below
  // reads that as idle, and the redraw that ends the replay throws the pasted
  // text away — so the message is lost and every retry pastes another copy at
  // the prompt (ct-49614: nine stacked copies, none submitted). Checked before
  // busy: "not reading input yet" is a stronger statement than "a turn is
  // running", and the type-ahead paste busy allows is exactly what is unsafe here.
  if (CODEX_RESUMING_LINE.test(newestPaintedFrame(region))) return "starting";
  if (codexHoldsMessageForStartup(region)) return "starting";
  if (TURN_SPINNER_OR_INTERRUPT.test(region)) return "busy";
  // Claude Code's own turn status line: a cycling asterisk glyph, a verb, an
  // ellipsis, then the elapsed time in parentheses — "✶ Perambulating… (50s ·
  // ↓ 161 tokens)". v2.1.270 prints no "esc to interrupt" anywhere on such a
  // pane (the footer says "← for agents"), so without this rule a running turn
  // with its composer painted read as idle (2026-09-14: the daemon skipped a
  // user's Escape as "no active turn" while the pane showed this line). The
  // finished form, "✻ Churned for 0s · done 9:52 AM", has no "… (" and stays idle.
  if (CLAUDE_TURN_STATUS_LINE.test(region)) return "busy";
  // The overpainted rule says a status line was drawn, not whether the turn is
  // still running. Busy is the reading that is safe either way: delivery pastes
  // into type-ahead without the leading Escape, and an idle composer still
  // submits the paste.
  if (CLAUDE_OVERPAINTED_RULE.test(region)) return "busy";
  // A composer scrolled past its ❯ row is still the composer, and it is the
  // live UI: a dialog replaces the box rather than drawing under it. Checked
  // before the dialog rules because the draft inside can be any text, a
  // scheduled task quoting "Esc to cancel" included.
  if (region.split("\n").some((line) => CLAUDE_COMPOSER_SCROLLED_ABOVE.test(line))) return "idle";
  // Rewind / cancel-able modal: distinguished from warnings by an Esc option.
  // Warnings have only "Press enter to continue" (no Esc). The "❯ (current)" marker
  // is also unique to the Rewind option list.
  // Workspace trust prompt (first launch in a directory). Its footer is
  // "Enter to confirm · Esc to cancel", so it must be recognized BEFORE the
  // Rewind rule below — misread as Rewind, the Escape we send is this dialog's
  // "No, exit": the agent quits, the resume loops, and the message never lands
  // (17 panes found dead on this on 2026-08-21).
  if (/Quick safety check|trust this folder|Is this a project you created/i.test(region)) return "trust";
  // Codex asks the same question with a numbered menu. Without this rule the
  // shape fell through to update_menu below — a numbered cursor row plus a
  // "Press enter to continue" footer — and the corrective sent Escape, which is
  // this dialog's "No, quit" (ct-49609).
  if (isCodexTrustDialog(region)) return "trust";
  if (isClaudeBypassWarning(region)) return "trust";
  // Claude Code's armed automatic continue at a usage limit also ends in "esc
  // to cancel", under a live composer. Escape there cancels the continue, and
  // the next one opens the real Rewind dialog (2026-09-30: three Escapes left a
  // limit-parked session holding every message for two hours). It is no modal.
  const dialogText = region.split("\n").filter((line) => !isClaudeAutoContinueLine(line)).join("\n");
  // The limit dialog ends in "Esc to cancel" too; named first so its Escape is
  // a deliberate dismissal, not a Rewind cancel that happens to fit.
  if (limitDialogOnPane(region)) return "limit_dialog";
  // Claude Code's unprompted suggestions ("We recommend compacting earlier")
  // replace the composer with a choice whose footer ends "esc not now". The
  // "‹ 400k ›" size picker carries a › that the idle rule reads as a composer
  // caret, so the pane read idle and every message for the session was pasted
  // into the dialog and held (seven sessions on 2026-11-13). Escape declines;
  // Enter would change the session's settings.
  if (/·\s*esc not now\s*$/im.test(dialogText)) return "offer_dialog";
  if (/Esc to cancel|❯\s*\(current\)/i.test(dialogText)) return "rewind";
  if (/What should Claude do instead\?/i.test(region)) return "interrupted";
  // Input prompt visible = no blocking modal. Real warnings ("Press enter to
  // continue", weekly-limit popup) replace the input box, so the prompt glyph
  // disappears while they're up. Persistent footer banners — "Update available!
  // Run: brew upgrade claude-code" sits below the input box on every turn —
  // match the warning regex but DON'T block input; checking idle first prevents
  // an Enter-press-loop that mis-classifies as AGENT_STUCK_WARNING for any
  // Claude Code session with an update pending. Mirrors injectViaTmuxInner's
  // own guard, which only acks warnings when no prompt is visible.
  // A numbered menu the agent never asked for, checked BEFORE the idle rule
  // below because it defeats that rule twice over. Codex's startup banner is:
  //
  //     Update available! 0.147.0 -> 0.153.0
  //   › 1. Update now (runs `bun install -g @openai/codex`)
  //     2. Skip
  //     3. Skip until next version
  //     Press enter to continue
  //
  // Its selection cursor is '›', which `promptVisible` reads as a live composer,
  // so the whole pane classified "idle" and took a paste + Enter. And its footer
  // says "Press enter to continue", so the warning rule would ALSO press Enter.
  // Both are wrong in the same direction: the cursor rests on "Update now", so
  // Enter runs a global package install inside the agent's pane. Escape is the
  // only safe key here (verified against codex 0.147.0), which is why this needs
  // its own state rather than folding into "warning".
  // Keyed on the menu's SHAPE, not on the banner text: the live region is the
  // last few lines, so "Update available!" has usually scrolled out of it by the
  // time we classify. What is always in view is a numbered option row carrying
  // the selection cursor, together with the "Press enter to continue" footer.
  // 0.169's footer is "enter continue · esc skip"; that menu is known by its
  // three option rows (isCodexUpdateDialog).
  //
  // That pair is specific enough to be safe. A Claude warning banner has the same
  // footer but no numbered options, so it stays "warning" and still gets Enter. An
  // AskUserQuestion menu has numbered options but not this footer, so it stays a
  // blocking menu for parseInteractivePrompt to handle rather than being dismissed
  // out from under the user.
  // Codex's "Choose working directory to resume this session" picker: a
  // `codex resume` launched in a cwd other than the rollout's recorded one. A
  // launch artifact the daemon caused, not a question for the user, so it is
  // answered in place (answerResumeCwdPicker) and never minted as a card.
  // Checked before the update-menu rule: same '›' + numbered rows + "Press
  // enter to continue" shape, but Escape here quits the resume into a bare
  // shell, and the next delivery would then paste into that shell.
  // Before the update-menu rule, which would press Escape at it.
  if (isCodexLoginScreen(region)) return "signed_out";
  if (isResumeCwdPicker(region)) return "cwd_picker";
  const regionLines = region.split("\n");
  const numberedCursorRow = regionLines.some((line, i) => /^\s*[›❯>]\s*\d+[.)]\s/.test(line) && !isComposerRow(regionLines, i));
  if (numberedCursorRow && (isCodexUpdateDialog(region) || /Press enter to continue|Update available!/i.test(region))) {
    return "update_menu";
  }
  // An unnumbered select dialog draws its highlight with the same ❯ glyph, so
  // it must be recognized before the idle rule below: a paste lands in no
  // composer there, and no key of ours is safe to press.
  if (parseSelectDialog(region.split("\n"))) return "menu";
  // A numbered dialog whose cursor sits on an option: the AskUserQuestion menu
  // and the safeguards "Session paused" interstitial ("❯ 1. Switch to Opus
  // 4.8"). The cursor glyph is the same ❯ the idle rule reads as a composer,
  // and it read so on 2026-09-15: the daemon pasted a message into the
  // interstitial, minted a paste receipt for it, and every later message to
  // the pane waited hours behind that receipt. Only a card answer (a poll)
  // moves this cursor; everything else holds.
  if (numberedCursorRow) return "menu";
  // The caret opens its row, as in isComposerRow. A glyph inside a row belongs
  // to a dialog: the autocompact offer's "Autocompact at ‹ 400k › tokens" read
  // as a composer, and messages were typed into the dialog until delivery gave
  // up (2026-11-13, jx7eahf).
  const promptVisible = /^\s?[❯›]/m.test(region);
  if (promptVisible) return "idle";
  // Teammate panel: a lead with background agents lists them under its footer
  // (⏺ main, ◯ name · state, "↓ N more") for as long as each stays addressable,
  // finished ones included ("◯ integrate-w1 … idle"). The chips say what the
  // agents do, never whether the lead's own turn runs: its spinner, "esc to
  // interrupt" and status line, checked above, say that. Read as busy under a
  // visible composer, every lead parked on its agents had its dormant or done
  // declaration promoted to working, and 157c9d08 sat "working" at an empty
  // prompt for six hours (2026-11-23). The chips decide only when no composer
  // is in view: a lead squeezed by teammate splits to the chip list alone (the
  // jx77h6jcsa0s freeze) is a live TUI taking type-ahead, and busy keeps the
  // paste from leading with Escape.
  if (backgroundAgentPanelOnPane(region)) return "busy";
  if (/Press enter to continue|Update available|weekly limit|recorded with model|⚠/i.test(region)) return "warning";
  return "unknown";
}

// Clients whose tmux readiness is classified WHOLE-PANE from their registry
// promptReadyPattern, with busy-detection checked first — not the claude-chrome
// ❯/›-glyph whitelist in classifyTmuxLiveState. Two ways in:
//  - No glyph at all: opencode (footer `ctrl+p commands`, placeholder `Ask
//    anything…`) and pi (status-bar context-budget segment, e.g. `0.0%/200k`).
//    Without this the injection pre-flight read their idle prompt as "unknown"
//    and refused to paste — a fresh opencode/pi launch's FIRST message never
//    delivered (ct-39174): tryStartedTmux reached the pane and logged "ready
//    (prompt visible)", then ensureTmuxReady threw AGENT_UNKNOWN_STATE and
//    delivery fell through to materialize/fresh-start, which both fail for a
//    store-owned client that has no session row until it has processed a turn.
//  - Glyph that LIES while busy: grok keeps its ❯ composer visible for the whole
//    turn (live pane capture, v1.0.5), so the glyph-whitelist path would read a
//    mid-turn pane "idle" and the paste's leading Escape would cancel the running
//    turn. grok needs the busy-first order this classifier guarantees. agy does
//    the same with its `>` composer ("esc to cancel" in the footer while busy).
export const GLYPHLESS_PROMPT_CLIENTS: ReadonlySet<AgentClientId> = new Set(["opencode", "pi", "grok", "cursor", "antigravity"]);

// The registry promptReadyPattern for a client classified whole-pane (see
// GLYPHLESS_PROMPT_CLIENTS above), null for the ❯/›-glyph clients. Every pane
// classification site that knows its client routes through this instead of
// re-testing set membership, so no site can fall back to the claude-chrome
// whitelist for a client it cannot read.
export function glyphlessPromptPattern(agentType: AgentClientId | undefined): RegExp | null {
  return agentType && GLYPHLESS_PROMPT_CLIENTS.has(agentType)
    ? localAgentClient(agentType).promptReadyPattern
    : null;
}

// Injection-readiness for a glyph-less client, tested against the WHOLE pane (not
// extractTmuxLiveRegion's tight live-region tail — opencode has no ─/━ separator,
// so that tail drops to the status bar and misses the footer marker). Tool
// permission prompts ride the store watcher (panePromptMonitoring:false), but
// grok's first-launch folder-trust dialog is a pane-driven modal that appears
// before any store exists — classifyGlyphlessClientPaneState reports it as
// "trust" so ensureTmuxReady can answer `y`. Otherwise readiness is the narrow
// question "is the TUI up and accepting input": a visible readyPattern with no
// active spinner means ready-to-paste. `busy` is best-effort — the store, not the
// pane, owns turn state — but a visible spinner still says to skip the
// interrupting Escape and paste into the type-ahead box instead.
export function classifyGlyphlessClientPaneState(
  paneContent: string,
  readyPattern: RegExp,
): TmuxLiveState {
  if (/-(?:ba)?sh:.*(?:No such file|command not found)/.test(paneContent)) return "exited";
  // Grok's first-launch folder-trust dialog is a pane-driven modal that appears
  // BEFORE any store/transcript exists (jx702ea). Without this rule the pane
  // classified "unknown" (no ❯ yet) and ensureTmuxReady's glyphless skip polled
  // until timeout, never sending the `y` the dialog asks for.
  if (isGrokTrustDialog(paneContent) || isCursorTrustDialog(paneContent) || isAntigravityTrustDialog(paneContent)) return "trust";
  if (isAgentLoginScreen(paneContent)) return "signed_out";
  // cursor-agent's tool approval menu ("Run this command?" … "Skip & tell the
  // agent what to do instead") when it runs without --force: only a person
  // can answer it, and its "→ Run (once)" row is not the composer.
  if (/Skip & tell the agent what to do instead/i.test(paneContent)) return "menu";
  // Busy before ready, always. Braille spinner frames + "esc to interrupt" cover
  // opencode/pi; `Esc:cancel` / `Waiting for response` / `[stop]` are grok's busy
  // chrome (live pane capture, v1.0.5 — the spinner sits in grok's HEADER, which a
  // short capture window can crop, so the footer/status text must count too).
  // CAUTION: keep these markers literal — grok's IDLE states contain the words
  // "send a message to interrupt", so a generic /interrupt/ heuristic would read
  // an idle grok pane as busy forever.
  // cursor-agent's spinner is a two-glyph braille pair before a verb
  // ("⠰⠳ Working", "⠀⠞ Editing") while its composer stays painted.
  // agy's footer reads "esc to cancel" for the whole turn (its spinner is an
  // eight-dot braille frame beside "Running command..."); idle it reads
  // "? for shortcuts". Its promo banners say "esc to dismiss", never "cancel".
  if (/⠋|⠙|⠹|⠸|⠼|⠴|⠦|⠧|⠇|⠏|⬝⬝|esc (?:to )?interrupt|esc to cancel|Esc:cancel|Waiting for response|\[stop\]/i.test(paneContent)) return "busy";
  if (/^\s*[\u2800-\u28FF]{2} [A-Z][a-z]+\b/m.test(paneContent)) return "busy";
  if (readyPattern.test(paneContent)) return "idle";
  return "unknown";
}

// Whole-pane live-state for a KNOWN client — the reaper's idle gates go through
// this. GLYPHLESS_PROMPT_CLIENTS classify with busy-first ordering against
// their registry pattern: classifyTmuxLiveState would read grok's persistent ❯
// composer as "idle" mid-turn (a busy grok must never look reapable), and read
// pi/opencode as a permanent "unknown" (their idle terminals were never
// reaped). Other clients keep the claude-chrome whitelist unchanged.
export function classifyLivePaneFor(agentType: AgentClientId, paneContent: string): TmuxLiveState {
  const glyphless = glyphlessPromptPattern(agentType);
  return glyphless
    ? classifyGlyphlessClientPaneState(paneContent, glyphless)
    : classifyTmuxLiveState(paneContent);
}

/** Whether reconcileStatusFromPane reads live tmux panes for `agentType`.
 *  antigravity paints a persistent busy/idle footer ("esc to cancel" vs
 *  "? for shortcuts" under ─ / >), so whole-pane busy-first classification
 *  is authoritative; the remaining GLYPHLESS_PROMPT_CLIENTS stay transcript-driven. */
export function usesPaneStatusReconcile(agentType: AgentClientId): boolean {
  return agentType === "antigravity" || !GLYPHLESS_PROMPT_CLIENTS.has(agentType);
}

/** Live pane busy/idle observation for reconcileStatusFromPane, or null when
 *  this client's status is reconciled from its transcript instead. */
export function paneReconcileObservation(
  agentType: AgentClientId,
  paneContent: string,
  extractLiveRegion: (pane: string) => string,
): { state: TmuxLiveState; turnRunning: boolean } | null {
  if (!usesPaneStatusReconcile(agentType)) return null;
  if (agentType === "antigravity") {
    const state = classifyLivePaneFor(agentType, paneContent);
    return { state, turnRunning: state === "busy" };
  }
  const region = extractLiveRegion(paneContent);
  return { state: classifyTmuxLiveState(region), turnRunning: claudeTurnRunningOnPane(region) };
}

// The Claude Code TUI renders its live UI (input box, or modal that replaces it) at the
// very bottom of the pane, bracketed by box-drawing separator runs. Everything above
// those separators is transcript — immutable history rendered as text — and must not
// influence inject decisions. Extracting the live region first means scrollback can
// never produce a false positive (the original bug: stale "Interrupted · What should
// Claude do instead?" transcript matched forever).
export function extractTmuxLiveRegion(paneContent: string): string {
  // The first-run picker draws no solid rule, so the short tail below would drop
  // its heading, the one row that names it.
  if (isClaudeOnboardingScreen(paneContent)) return paneContent.slice(paneContent.search(CLAUDE_ONBOARDING_HEADING)).trimEnd();
  const lines = paneContent.replace(/\s+$/, "").split("\n");
  const TAIL = 25;
  const tail = lines.slice(-TAIL);
  const codexPrompt = tail.map((line) => /^\s*›(?:\s|$)/.test(line)).lastIndexOf(true);
  if (codexPrompt >= 0) {
    // Full-screen Codex (0.169) pins the composer to the bottom, a screen below this line.
    const above = lines.slice(0, lines.length - tail.length + codexPrompt).filter((line) => line.trim()).at(-1);
    if (above && CODEX_RESUMING_LINE.test(above)) return [above, ...tail.slice(codexPrompt)].join("\n");
    const beforePrompt = tail.slice(0, codexPrompt);
    const queue = beforePrompt.map((line) => /^\s*• Messages to be submitted after next tool call \(press esc to interrupt and send immediately\)\s*$/.test(line)).lastIndexOf(true);
    if (queue >= 0 && beforePrompt.slice(queue + 1).every((line) => !line.trim() || /^\s{2,}\S/.test(line))) {
      return tail.slice(queue).join("\n");
    }
    const working = beforePrompt.map((line) => /^\s*• .+\([^\n]*esc to interrupt\)\s*$/.test(line)).lastIndexOf(true);
    if (working >= 0 && beforePrompt.slice(working + 1).every((line) => !line.trim())) {
      return tail.slice(working).join("\n");
    }
  }
  const isSep = (line: string) => /^[─━]{20,}\s*$/.test(line) || isTitledRule(line) || CLAUDE_OVERPAINTED_RULE.test(line);
  const sepIdx: number[] = [];
  for (let i = 0; i < tail.length; i++) {
    if (isSep(tail[i])) sepIdx.push(i);
  }
  // A composer box taller than the tail leaves only its bottom rule in it: a
  // long typed draft renders in full, where a paste collapses to one chip line.
  // The pane then read "unknown" with no ❯ in view, and every later message
  // held until a person pressed Enter (jx76rqh, 2026-10-05). When nothing under
  // that lone rule is a dialog and the nearest rule above it opens onto the
  // composer caret, the box runs from there.
  let rows = tail;
  let boxTop = sepIdx.length >= 2 ? sepIdx[sepIdx.length - 2] : -1;
  if (sepIdx.length === 1) {
    const below = tail.slice(sepIdx[0] + 1);
    if (!below.some((line) => /[❯›]/.test(line) || isMenuFooterRow(line))) {
      const bottom = lines.length - tail.length + sepIdx[0];
      for (let i = bottom - 1; i >= 0; i--) {
        if (!isSep(lines[i])) continue;
        // A composer scrolled past its ❯ row opens onto the end of its draft,
        // not the caret; its own top rule names it.
        if (COMPOSER_CARET_ROW.test(lines[i + 1] ?? "") || CLAUDE_COMPOSER_SCROLLED_ABOVE.test(lines[i])) { rows = lines; boxTop = i; }
        break;
      }
    }
  }
  if (boxTop >= 0) {
    // Input box: take the box body AND everything below the box (the footer).
    // The footer is where Claude Code renders "esc to interrupt" while it is
    // generating — and the input box (❯) stays visible the whole time for
    // type-ahead. Slicing to `bot` (box body only) hid that marker, so a busy
    // agent showing its input box was misclassified "idle" and we pasted into
    // it; the queued text never submitted, never acked, and retried forever.
    // Nothing but the live footer renders below the box, so this can't pull in
    // scrollback (the reason the region is narrowed in the first place).
    const top = boxTop;
    // Claude Code v2.1.270 stopped printing "esc to interrupt" in that footer.
    // The running turn's only marker is now its own status line, rendered
    // above the box ("✶ Perambulating… (50s · ↓ 161 tokens)"). Carry that line
    // in from anywhere below the newest transcript item (⏺): Claude Code renders
    // queued messages, a "⎿ Tip:" line and notices like "✔ Update installed"
    // between the two, and reading only the nearest line classified a busy pane
    // idle, which licensed a second write of a message the agent had queued
    // (2026-09-29, jx74ek4). It cannot be scrollback: the finished form reads
    // differently, and everything above the newest ⏺ is left out.
    let status: string[] = [];
    for (let i = top - 1; i >= 0 && !/^⏺/.test(rows[i]); i--) {
      if (CLAUDE_TURN_STATUS_LINE.test(rows[i])) { status = [rows[i]]; break; }
    }
    // The box's top rule stays in the region: it is how the classifier tells
    // the composer row ("❯ 5) …", a typed draft) from a dialog's cursor row
    // (isComposerRow).
    return [...status, ...rows.slice(top)].join("\n");
  }
  if (sepIdx.length === 1) {
    // Modal or busy indicator: one separator, content lives below it. The
    // rule stays in, as for a box (isComposerRow).
    return tail.slice(sepIdx[0]).join("\n");
  }
  // No separators visible — could be spinner-only or unusual UI. Use a tight tail
  // (5 lines) so transcript text from older turns can't reach the classifier.
  return tail.slice(-5).join("\n");
}
