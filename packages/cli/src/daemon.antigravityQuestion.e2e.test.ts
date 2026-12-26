import { afterAll, describe, expect, test } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { injectViaTmux } from "./daemon.js";
import { isAskUserQuestionMenu, parseInteractivePrompt, resolveInteractiveQuestions, writeInFieldOpen, writeInKey } from "./interactivePrompt.js";
import { tmuxRun } from "./tmux.js";
import { hasBinary } from "./test-helpers/binaryProbe.js";
import { pollUntil } from "./test-helpers/pollUntil.js";

// Antigravity 1.6.4's question menu, copied from its terminal. Its free-text row is "Write-in...": a digit opens a field
// under the options, and Enter sends what was typed there. Escape answers "skipped" and starts a turn. A person's reply
// was held on this menu as if it were a terminal dialog (jx74cc6, 2026-12-26).
const RULE = "─".repeat(60);
const FOOTER = "esc to cancel                                  auto · Gemini Neon · high · ⚑ 1 needs you · alt+[ agents";
const MENU = ["? Which color do you like?", "", "Question", RULE, "", "Question 1/1: Which color do you like?", "", "> 1. Red", "  2. Green", "  3. Blue", "  4. Write-in...", "", "  ↑/↓ Navigate · enter Select · esc Skip", FOOTER].join("\n");
const FIELD = ["Question 1/1: Which color do you like?", "", "  1. Red", "  2. Green", "  3. Blue", "> 4. Write-in...", "  Your answer:", "  teal", "", "  enter Submit · esc Back", FOOTER].join("\n");

describe("Antigravity's question menu", () => {
  test("is the agent's question, so its card takes words", () => {
    const menu = parseInteractivePrompt(MENU, true)!;
    expect(menu.options.map((o) => o.label)).toEqual(["Red", "Green", "Blue", "Write-in..."]);
    expect(isAskUserQuestionMenu(menu)).toBe(true);
    expect(writeInKey(menu)).toBe("4");
    expect(resolveInteractiveQuestions(menu, null)[0].terminalDialog).toBeUndefined();
  });

  test("the write-in field is told from the menu", () => {
    expect(writeInFieldOpen(MENU)).toBe(false);
    expect(writeInFieldOpen(FIELD)).toBe(true);
  });

  test("Claude Code's menu has no write-in row", () => {
    expect(writeInKey({ options: [{ label: "Write-in..." }, { label: "Type something." }] })).toBeNull();
  });
});

const FAKE = `
import sys, tty, termios
FOOTER = ${JSON.stringify(FOOTER)}
RULE = ${JSON.stringify(RULE)}
opts = ["Red", "Green", "Blue", "Write-in..."]
sel, field, words = 0, False, ""
def render():
    rows = ["? Which color do you like?", "", "Question", RULE, "", "Question 1/1: Which color do you like?", ""]
    rows += [("> " if i == sel else "  ") + str(i + 1) + ". " + o for i, o in enumerate(opts)]
    rows += ["  Your answer:"] + ["  " + w for w in words.split(chr(10))] + ["", "  enter Submit · esc Back"] if field else ["", "  ↑/↓ Navigate · enter Select · esc Skip"]
    sys.stdout.write(chr(27) + "[2J" + chr(27) + "[H" + (chr(13) + chr(10)).join(rows + [FOOTER]))
    sys.stdout.flush()
def done(answer):
    sys.stdout.write(chr(27) + "[2J" + chr(27) + "[HANSWER=[" + answer.replace(chr(10), "<LF>") + "]" + chr(13) + chr(10))
    sys.stdout.flush()
    sys.exit(0)
fd = sys.stdin.fileno()
old = termios.tcgetattr(fd)
try:
    tty.setraw(fd)
    sys.stdout.write(chr(27) + "[?2004h")
    render()
    paste = False
    while True:
        ch = sys.stdin.read(1)
        if ch == chr(27):
            nxt = sys.stdin.read(1) if field else ""
            if nxt == "[":
                seq = ""
                while not seq.endswith("~"):
                    seq += sys.stdin.read(1)
                paste = seq == "200~"
                continue
            done("skipped")
        if field:
            if ch == chr(13) and not paste:
                done(words)
            words += chr(10) if ch == chr(13) else ch
        elif ch in "1234":
            sel = int(ch) - 1
            if sel < 3:
                done(opts[sel])
            field = True
        render()
finally:
    termios.tcsetattr(fd, termios.TCSADRAIN, old)
`;

describe.skipIf(!hasBinary("tmux") || !hasBinary("python3"))("a person's reply to Antigravity's question", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "agy-question-"));
  const script = path.join(dir, "menu.py");
  fs.writeFileSync(script, FAKE);
  afterAll(() => fs.rmSync(dir, { recursive: true, force: true }));

  async function answer(label: string, content: string): Promise<string> {
    const session = `agy-question-${label}-${process.pid}`;
    const pane = () => tmuxRun(["capture-pane", "-p", "-J", "-t", `${session}:0.0`]).stdout;
    tmuxRun(["new-session", "-d", "-s", session, "-x", "150", "-y", "40", `python3 ${script}; sleep 60`]);
    try {
      await pollUntil(() => pane().includes("esc Skip"), "the menu");
      await injectViaTmux(`${session}:0.0`, content, "antigravity");
      await pollUntil(() => pane().includes("ANSWER="), "the answer");
      return pane().match(/ANSWER=\[([\s\S]*?)\]/)![1];
    } finally {
      tmuxRun(["kill-session", "-t", session]);
    }
  }

  test("typed in the composer, it goes into the write-in field whole", async () => {
    expect(await answer("typed", "yea it should wait\n- but 2 is a bad bug")).toBe("yea it should wait<LF>- but 2 is a bad bug");
  }, 60_000);

  test("typed in the card's box, it goes there too, never through Escape", async () => {
    expect(await answer("card", JSON.stringify({ __cc_poll: true, text: "teal", display: "teal" }))).toBe("teal");
  }, 60_000);

  test("naming an option picks it", async () => {
    expect(await answer("named", "green")).toBe("Green");
  }, 60_000);

  test("another session's message still waits for the person", async () => {
    const sent = answer("machine", '<session-message from="jx70000">status?</session-message>');
    expect((await sent.then(() => null, (e) => e))?.message).toContain("waiting for a human answer");
  }, 60_000);
});
