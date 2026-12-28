import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { classifyStartedPane } from "./daemon.js";
import { parseInteractivePrompt } from "./interactivePrompt.js";
import { blockAt, functionBlock } from "./test-helpers/sourceRegion.js";
import { classifyTmuxLiveState, extractTmuxLiveRegion, isClaudeBypassWarning } from "./tmuxPaneState.js";

// Claude Code 2.1.358 resumed in a folder it does not trust yet and whose
// settings declare hooks, as logged on 32.187.0.90 (ct-119546). The ⚠ row made the
// resume press Escape, which is "No, exit"; the dead dialog then held the message.
const OPEN = [
  "~/src/app (main *): claude --resume sid",
  "",
  "\u2500".repeat(80),
  " Accessing workspace:",
  "",
  " /home/ubuntu/src/app",
  "",
  " Quick safety check: Is this a project you created or one you trust? (Like your own code, a well-known open source project, or work from your team). If not, take a moment to review what's in this folder first.",
  "",
  " Claude Code'll be able to read, edit, and execute files here.",
  "",
  " \u26a0 This folder configures hooks that can run commands without asking, declared in .claude/settings.json",
  "",
  " Trusting this folder loads .claude/settings.json (runs commands).",
  " Files here can run code and change settings without asking. Security guide",
  "",
  " \u276f No, exit",
  "   Yes, I trust this folder",
  "",
  " enter to confirm \u00b7 esc to cancel",
].join("\n");
const QUIT = `${OPEN}\n\nClaude Code didn't start because this folder isn't trusted.\nRun claude again and choose Yes, or run it in another folder.\n~/src/app (main *): `;
const WARNING = "\u26a0 This session was recorded with model opus\nPress enter to continue";

const stateOf = (pane: string) => classifyTmuxLiveState(extractTmuxLiveRegion(pane));

describe("a trust dialog Claude has quit", () => {
  test("reads as an exited agent, and as a failed launch", () => {
    expect(stateOf(OPEN)).toBe("trust");
    expect(stateOf(QUIT)).toBe("exited");
    expect(classifyStartedPane(OPEN, /\u276f/)).toBe("trust");
    expect(classifyStartedPane(QUIT, /\u276f/)).toBe("fatal");
  });

  test("a new dialog painted below the old one is open again", () => {
    expect(stateOf(`${QUIT}\n${OPEN}`)).toBe("trust");
  });
});

// Runs one block of the resume with its collaborators stubbed.
const resume = functionBlock(readFileSync(new URL("./daemon.ts", import.meta.url), "utf8"), "autoResumeSessionInner").text;
async function run(anchor: string, pane: string, content: string) {
  const accepted: string[] = [], keys: string[] = [];
  let polls = 0;
  const deps: Record<string, unknown> = {
    tmuxSession: "target", opts: undefined, agentType: "claude", shortId: "sid", sessionId: "sid", requestedId: "sid", content, fatalErrors: [], promptPattern: /[\u276f\u203a]/,
    tmuxExec: async (args: string[]) => {
      if (args[0] === "send-keys") keys.push(args.at(-1)!);
      else if (polls++) return { stdout: "\u276f " };
      return { stdout: pane };
    },
    acceptTrustPrompt: async (target: string) => { accepted.push(target); return true; },
    classifyTmuxLiveState, extractTmuxLiveRegion, isClaudeBypassWarning, parseInteractivePrompt,
    parsePollMessage: (text: string) => (text === "poll" ? {} : null), inputGuard: () => async () => {},
    paneContentAfterLaunchEcho: (text: string) => text, heldFatal: () => "booting", fatalPaneSince: new Map(), livenessFromTmuxState: () => "alive", authorizesTeardown: () => false,
    isTmuxAgentAlive: async () => true, resumeFatalReasons: new Map(), InputBlockedError: class extends Error {},
    isCodexUpdateDialog: () => false, isMachineDeliveredMessage: () => false, isClaudeIdleResumeDialog: () => false, isAgentLoginScreen: () => false,
    isClaudeOnboardingScreen: () => false, isAccountCopyDialog: () => false, isDeliveryVerdict: () => true, logDelivery: () => {},
  };
  const code = `async function run() { const startTime = Date.now(), maxPollMs = 2000; let ready = ${anchor.includes("if (ready")}; ${blockAt(resume, resume.indexOf(anchor)).text} }`;
  await new Function(...Object.keys(deps), `${new Bun.Transpiler({ loader: "ts" }).transformSync(code)}; return run();`)(...Object.values(deps));
  return { accepted, keys };
}
const READINESS = "    while (Date.now() - startTime < maxPollMs)";
const WARNINGS = "    if (ready || !content)";

describe("resuming a session in a folder Claude does not trust yet", () => {
  test.each([["with a message", "hello"], ["with none", ""]])("answers the dialog, %s", async (_name, content) => {
    expect((await run(READINESS, OPEN, content)).accepted).toEqual(["target"]);
  });

  test.each(["hello", "", "poll"])("never presses Escape on it (%p)", async (content) => {
    expect((await run(WARNINGS, OPEN, content)).keys).toEqual([]);
  });

  test("a real startup warning is still cleared", async () => {
    expect((await run(WARNINGS, WARNING, "hello")).keys).toEqual(["Escape"]);
  });
});
