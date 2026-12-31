import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { classifyWorkState } from "@codecast/shared/contracts";
import { addOwnMessages } from "./ownMessages.js";
import { closeSyntheticPrompt, highlightFailureCount, HIGHLIGHT_HOLD_AFTER_FAILURES, selectHighlightedOption, selectRowHasLabel } from "./daemon.js";
import * as interactivePrompt from "./interactivePrompt.js";
import { stopWatch } from "./resumeClaim.js";
import { functionBlock } from "./test-helpers/sourceRegion.js";
import { CLAUDE_KEEP_BYPASS_OPTION, offerKeepOption, isClaudeAutoDefaultOffer } from "./agentOffers.js";
import { isClaudeOnboardingScreen } from "./tmuxPaneState.js";

// Claude Code's offer to make auto mode the default, found already open on a
// pane (claudeOnboarding.ts declines it before a launch), and the status a
// session gets while any dialog of the terminal's own waits for a person.

const pane = (name: string) => readFileSync(new URL(`./__fixtures__/claude-panes/${name}`, import.meta.url), "utf8");
const offer = pane("auto-default-offer.txt");
const YES = "Yes, set auto mode as my default permission mode";
const daemon = readFileSync(new URL("./daemon.ts", import.meta.url), "utf8");

/** checkForInteractivePrompt over a fake pane whose arrow keys move the cursor and whose Enter picks the row. */
async function check(screen: string, opts: { target: string; frozen?: boolean; afterFirstRead?: string; paneCreatedAt?: number; callers?: number; realClose?: boolean }) {
  const keys: string[] = [];
  const picked: string[] = [];
  const statuses: string[] = [];
  const closed: string[] = [];
  const cards: any[] = [];
  const order: string[] = [];
  let lines = screen.split("\n");
  let reads = 0;
  const locks = new Map<string, Promise<unknown>>();
  const tmuxExec = async (args: string[]) => {
    if (args[0] === "capture-pane") {
      if (reads++ === 1 && opts.afterFirstRead !== undefined) lines = opts.afterFirstRead.split("\n");
      return { stdout: lines.join("\n"), stderr: "" };
    }
    const key = args.at(-1)!;
    keys.push(key);
    const at = lines.findIndex((line) => /^(?:  ❯|›) /.test(line));
    const cursor = lines[at].match(/^(?:  ❯|›) /)![0];
    if (key === "Enter") { picked.push(lines[at].slice(cursor.length).trim()); lines = ["❯ "]; }
    else if (!opts.frozen) {
      const to = at + (key === "Down" ? 1 : -1);
      lines[at] = " ".repeat(cursor.length) + lines[at].slice(cursor.length);
      lines[to] = cursor + lines[to].slice(cursor.length);
    }
    return { stdout: "", stderr: "" };
  };
  const deps: Record<string, unknown> = {
    ...interactivePrompt, tmuxExec, offerKeepOption, selectRowHasLabel, highlightFailureCount, HIGHLIGHT_HOLD_AFTER_FAILURES,
    selectHighlightedOption, pendingInteractivePrompts: new Map(), lastEmittedSyntheticPrompt: new Map(), permissionRecordPending: new Set(),
    findSessionFile: () => null, primeOpenTaskScan: async () => {}, reconcileStatusFromPane: () => {}, log: () => {},
    isAgentLoginScreen: () => false, isClaudeOnboardingScreen, isClaudeBypassWarning: () => false, isCodexUpdateDialog: () => false, isResumeCwdPicker: () => false,
    usageLimitMenuBanner: () => null, spendLimitDialogBanner: () => null, sessionHasPendingAskUserQuestion: () => false, autoDenyDeadline: () => null,
    nextSyntheticPromptUuid: (id: string) => id, interactivePromptMessageUuid: () => "interactive-prompt-1", sessionPromptAnchor: () => null,
    extractAssistantProseAbovePrompt: () => "", sessionJsonlHasAssistantProse: () => false, readAskUserQuestionInput: () => null,
    sendAgentStatus: (_s: unknown, _c: string, _id: string, status: string) => { statuses.push(status); order.push(status); },
    closeSyntheticPrompt: opts.realClose ? closeSyntheticPrompt : async (_id: string, _c: string, _s: unknown, resolution: string) => { closed.push(resolution); },
    addOwnMessages, daemonStartedAt: 1000, tmuxSessionCreatedAtMs: async () => opts.paneCreatedAt ?? 2000,
    withTmuxLock: async (target: string, fn: () => Promise<unknown>) => {
      const mine = (locks.get(target) ?? Promise.resolve()).then(fn);
      locks.set(target, mine.catch(() => {}));
      return mine;
    },
  };
  const js = new Bun.Transpiler({ loader: "ts" }).transformSync(functionBlock(daemon, "checkForInteractivePrompt").text);
  const run = new Function(...Object.keys(deps), `${js}; return checkForInteractivePrompt;`)(...Object.values(deps));
  await Promise.all(Array.from({ length: opts.callers ?? 1 }, () => run(opts.target, "sid", "conv", { addMessages: async (m: any) => { cards.push(...m.messages); order.push("card"); } }, 0)));
  return { keys, picked, statuses, closed, cards, order };
}

test("an offer already open is answered No, keep bypass permissions, with no card", async () => {
  expect(await check(offer, { target: "open" })).toEqual({
    keys: ["Down", "Enter"], picked: [CLAUDE_KEEP_BYPASS_OPTION], statuses: [], closed: [CLAUDE_KEEP_BYPASS_OPTION], cards: [], order: [],
  });
});

// Rebuilt from the card the daemon posted for it on 2026-12-31 (Claude Code
// 2.1.358): the title, body and rows are that card's, the frame is the offer's above.
const compactNotice = `${"─".repeat(142)}
  Autocompact now defaults to 400k tokens

  Auto will now compact near 400k tokens instead of 1M. Quality should stay the same for most tasks at lower usage and cost, especially on long
  sessions. You can change your model's compaction threshold at any time with /autocompact.

  ❯ Apply (all models)
    Apply (Opus 5.6 only)
    Keep 1M
`;

test.each([["no footer", compactNotice], ["a footer", `${compactNotice}\n  enter to confirm · esc to decline\n`]])("the smaller autocompact default is answered Keep 1M, with no card (%s)", async (name, screen) => {
  expect(await check(screen, { target: `compact ${name}` })).toEqual({
    keys: ["Down", "Down", "Enter"], picked: ["Keep 1M"], statuses: [], closed: ["Keep 1M"], cards: [], order: [],
  });
});

test("an autocompact notice is an offer only on its own title, with a row that keeps the size", () => {
  expect(offerKeepOption(compactNotice)).toBe("Keep 1M");
  expect(offerKeepOption(compactNotice.replace("Autocompact now defaults to 400k tokens", "Which size should we use?"))).toBeNull();
  expect(offerKeepOption(compactNotice.replace("    Keep 1M\n", ""))).toBeNull();
  expect(offerKeepOption(`${compactNotice}\n❯ \n  ⏵⏵ bypass permissions on`)).toBeNull();
});

// Rebuilt from the cards the daemon posted for nine runs on 2026-12-31: the limit
// notice was the card's header, the two lines its question, the rows its options.
const rateLimitMenu = `■ You've hit your usage limit. Visit https://chatgpt.com/settings/usage to purchase more credits or try again at Jan 6th, 2027 1:43 AM.

  Approaching rate limits
  Switch to gpt-6-luna for lower credit usage?

› 1. Switch to gpt-6-luna                  Fast and affordable agentic coding model.
  2. Keep current model
  3. Keep current model (never show again)  Hide future rate limit reminders about switching models.

  Press enter to confirm or esc to go back
`;

test("Codex's lower credit model menu is answered Keep current model, with no card", async () => {
  expect(await check(rateLimitMenu, { target: "codex-limit" })).toEqual({
    keys: ["Down", "Enter"], picked: ["2. Keep current model"], statuses: [], closed: ["Keep current model"], cards: [], order: [],
  });
});

test("a Codex menu is the credit offer only on its own words, with the row that changes nothing", () => {
  expect(offerKeepOption(rateLimitMenu)).toBe("Keep current model");
  expect(offerKeepOption(rateLimitMenu.replace("Approaching rate limits\n", "Which model should the job use?\n"))).toBeNull();
  expect(offerKeepOption(rateLimitMenu.replace("  2. Keep current model\n", "").replace("  3.", "  2."))).toBeNull();
});

test("checks that race for one pane answer it once", async () => {
  const got = await check(offer, { target: "raced", callers: 3 });
  expect(got.keys).toEqual(["Down", "Enter"]);
  expect(got.closed).toHaveLength(1);
});

test("a card an earlier daemon posted for the offer is closed by its derived id; a pane born under this one has none", async () => {
  const restarted = await check(offer, { target: "restarted", paneCreatedAt: 500, realClose: true });
  expect(restarted.cards.map((m) => [m.messageUuid, m.toolResults[0]])).toEqual([
    ["interactive-prompt-1-closed", { toolUseId: "interactive-prompt-1", content: CLAUDE_KEEP_BYPASS_OPTION }],
  ]);
  expect((await check(offer, { target: "young", realClose: true })).cards).toEqual([]);
});

test("the row is found by its words when the cursor already sits on it", async () => {
  const moved = offer.replace(`❯ ${YES}`, `  ${YES}`).replace(`  ${CLAUDE_KEEP_BYPASS_OPTION}`, `❯ ${CLAUDE_KEEP_BYPASS_OPTION}`);
  expect((await check(moved, { target: "moved" })).keys).toEqual(["Enter"]);
});

test("a screen that changed before the first key gets no key", async () => {
  expect((await check(offer, { target: "changed", afterFirstRead: pane("resume-other-account.txt") })).keys).toEqual([]);
});

test("a highlight that will not move never confirms, and reaches a person as a card in the end", async () => {
  let last = await check(offer, { target: "frozen", frozen: true });
  expect(last.cards).toEqual([]);
  for (let i = 1; i < HIGHLIGHT_HOLD_AFTER_FAILURES; i++) last = await check(offer, { target: "frozen", frozen: true });
  expect(last.keys).not.toContain("Enter");
  expect(last.cards).toHaveLength(1);
  expect(last.statuses).toEqual(["permission_blocked"]);
}, 60_000);

test("only the painted offer with its exact words is recognized", () => {
  expect(isClaudeAutoDefaultOffer(offer)).toBe(true);
  expect(isClaudeAutoDefaultOffer(`${offer}\n❯ \n  ⏵⏵ bypass permissions on`)).toBe(false);
  expect(isClaudeAutoDefaultOffer(offer.replace(CLAUDE_KEEP_BYPASS_OPTION, "No, keep plan mode"))).toBe(false);
  expect(isClaudeAutoDefaultOffer(offer.replace("Make auto mode your default permission mode?", "Use auto mode instead?"))).toBe(false);
  expect(isClaudeAutoDefaultOffer(offer.replace(`    ${CLAUDE_KEEP_BYPASS_OPTION}`, `    Ask me later\n    ${CLAUDE_KEEP_BYPASS_OPTION}`))).toBe(false);
});

test("a blank-heavy pane costs one pass", () => {
  const blank = Array.from({ length: 220 }, () => " ".repeat(400)).join("\n");
  const started = performance.now();
  for (let i = 0; i < 20; i++) isClaudeAutoDefaultOffer(`${blank}\n${offer}`);
  expect(performance.now() - started).toBeLessThan(500);
});

test("any other dialog of the terminal's own gets a card and files the session under Needs You over a dormant pin", async () => {
  const got = await check(pane("resume-other-account.txt"), { target: "other" });
  expect(got.keys).toEqual([]);
  expect(got.cards).toHaveLength(1);
  expect(got.cards[0].toolCalls[0].input.questions[0].terminalDialog).toBe(true);
  expect(got.statuses).toEqual(["permission_blocked"]);
  const row = { isIdle: true, awaitingInput: false, hasPending: true, isUnresponsive: false, messageCount: 5, killed: false, declaredStatus: "dormant" as const, pinSpeaks: true, verifiedWake: true };
  expect(classifyWorkState({ ...row, agentStatus: "idle", hasPending: false })).toBe("dormant");
  expect(classifyWorkState({ ...row, agentStatus: "permission_blocked" })).toBe("needs_input");
});

test("the external imports question is only reported: no key, a card, then blocked", async () => {
  const got = await check(pane("external-imports.txt"), { target: "imports" });
  expect(got.keys).toEqual([]);
  expect(got.cards[0].toolCalls[0].input.questions[0].terminalDialog).toBe(true);
  // The card first: a session that never ran a turn has no other message, and an empty session files as new.
  expect(got.order).toEqual(["card", "permission_blocked"]);
});

test.each(["theme-picker.txt", "theme-picker-80.txt"])("the first-run theme picker gets no key and no card (%s)", async (name) => {
  expect(interactivePrompt.parseInteractivePrompt(pane(name))).not.toBeNull();
  const got = await check(pane(name), { target: name });
  expect({ keys: got.keys, cards: got.cards, statuses: got.statuses }).toEqual({ keys: [], cards: [], statuses: [] });
});

test.each([["idle", ["permission_blocked"]], ["permission_blocked", []]])("a dialog still up on a later pass leaves the session blocked (last sent: %s)", async (last, want) => {
  const sent: string[] = [];
  const deps: Record<string, unknown> = {
    ...interactivePrompt, stopWatch, swapHeld: () => false, isSupersededInPass: () => false, resumeSessionCache: new Map([["sid", "t"]]), resumeInFlight: new Set(),
    expectedHibernationExits: new Set(), restartingSessionIds: new Map(), RESTART_GUARD_TTL_MS: 0, log: () => {}, isTmuxSessionMissingError: () => false,
    tmuxExec: async () => ({ stdout: pane("external-imports.txt"), stderr: "" }), syncServiceRef: {}, readConversationCache: () => ({ sid: "conv" }),
    pendingInteractivePrompts: new Map([["sid", { timestamp: 0, options: [], terminalDialog: true }]]), lastSentAgentStatus: new Map([["sid", last]]),
    sendAgentStatus: (_s: unknown, _c: string, _id: string, status: string) => { sent.push(status); },
    checkForInteractivePrompt: async () => {}, closeSyntheticPrompt: async () => { throw new Error("closed a standing dialog"); }, handleDeadSession: async () => {},
  };
  const js = new Bun.Transpiler({ loader: "ts" }).transformSync(functionBlock(daemon, "heartbeatHealthCheck").text);
  await new Function(...Object.keys(deps), `${js}; return heartbeatHealthCheck;`)(...Object.values(deps))("sid");
  expect(sent).toEqual(want as string[]);
});
