import { afterAll, describe, expect, test } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { injectThroughPane, injectViaTmux } from "./daemon.js";
import { isAskUserQuestionMenu, parseInteractivePrompt, resolveInteractiveQuestions, writeInFieldOpen, writeInKey } from "./interactivePrompt.js";
import { planLine } from "./planMenu.js";
import { tmuxRun } from "./tmux.js";
import { hasBinary } from "./test-helpers/binaryProbe.js";
import { pollUntil } from "./test-helpers/pollUntil.js";
import { answerInWriteInField, leaveWriteInField, writeInFieldText } from "./writeInField.js";

// Antigravity 1.6.4's question menu, copied from its terminal. Its free-text row is "Write-in...": a digit opens a field
// under the options, and Enter sends what was typed there. Escape answers "skipped" and starts a turn. A person's reply
// was held on this menu as if it were a terminal dialog (jx74cc6, 2026-12-26).
const RULE = "─".repeat(60);
const FOOTER = "esc to cancel                                  auto · Gemini Neon · high · ⚑ 1 needs you · alt+[ agents";
const MENU = ["? Which color do you like?", "", "Question", RULE, "", "Question 1/1: Which color do you like?", "", "> 1. Red", "  2. Green", "  3. Blue", "  4. Write-in...", "", "  ↑/↓ Navigate · enter Select · esc Skip", FOOTER].join("\n");
const FIELD = ["Question 1/1: Which color do you like?", "", "  1. Red", "  2. Green", "  3. Blue", "> 4. Write-in...", "", "  Your answer:", "  teal", "", "  enter Submit · esc Back", FOOTER].join("\n");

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

  test("a long draft that scrolled the field's title away is still a draft", async () => {
    const long = [...Array.from({ length: 60 }, (_, i) => `  line ${i}`), "", "  enter Submit · esc Back", FOOTER].join("\n");
    expect(writeInFieldOpen(long)).toBe(true);
    const keys: string[] = [];
    const io = { read: async () => long, key: async (k: string) => keys.push(k), type: async (t: string) => keys.push(t) };
    expect(await leaveWriteInField(io, "teal")).toBe("draft");
    expect(keys).toEqual([]);
  });

  test("nothing is typed when the field did not open empty", async () => {
    const keys: string[] = [];
    const io = { read: async () => FIELD, key: async (k: string) => keys.push(k), type: async (t: string) => keys.push(t) };
    expect(writeInFieldText(FIELD)).toBe("teal");
    await expect(answerInWriteInField(io, parseInteractivePrompt(MENU, true)!, "blue")).rejects.toThrow("did not open empty");
    expect(keys).toEqual(["4"]);
  });

  test("in a terminal outside tmux the card's words go into the field too, for Antigravity only", async () => {
    const drive = async (agent: "antigravity" | "claude", answer: object = { text: "teal", display: "teal" }, menu = MENU) => {
      const seen: string[] = [];
      let screen = menu;
      const pane = {
        name: "test", readScreen: async () => screen, sendKeystrokes: async () => {},
        sendText: async (text: string) => seen.push(text),
        sendKey: async (key: string) => { seen.push(key); if (key === "4") screen = FIELD.replace("  teal", ""); },
      };
      await injectThroughPane(pane, JSON.stringify({ __cc_poll: true, ...answer }), false, agent).catch((e) => seen.push(e.reason));
      return seen;
    };
    expect(await drive("antigravity")).toEqual(["4", "teal", "Enter"]);
    expect(await drive("claude")).toEqual(["Escape", "teal", "Enter"]);
    const ten = MENU.replace("  4. Write-in...", [..."456789"].map((n) => `  ${n}. Color ${n}`).concat("  10. Juliet", "  11. Write-in...").join("\n"));
    expect(await drive("antigravity", { keys: ["2", "10", "Right", "Enter"], display: "Green, Juliet", multi: true }, ten)).toEqual(["above-nine"]);
  });

  test("Enter is never pressed when a row above 9 cannot be highlighted", async () => {
    const keys: string[] = [];
    const io = { read: async () => MENU, key: async (k: string) => keys.push(k), type: async (t: string) => keys.push(t) };
    const options = [...Array.from({ length: 9 }, (_, i) => ({ label: `Option ${i}` })), { label: "Write-in..." }];
    await expect(answerInWriteInField(io, { options }, "teal")).rejects.toThrow("could not be highlighted");
    expect(keys).toEqual(Array(10).fill("Down"));
  });

  test("Claude Code's menu has no write-in row", () => {
    expect(writeInKey({ options: [{ label: "Write-in..." }, { label: "Type something." }] })).toBeNull();
  });
});

const FAKE = `
import sys, tty, termios, select, os
FOOTER = ${JSON.stringify(FOOTER)}
RULE = ${JSON.stringify(RULE)}
opts = sys.argv[1].split(",") + ["Write-in..."]
sel, field, words = 0, False, ""
def key():
    global buf
    while not buf:
        buf = os.read(0, 4096).decode("utf-8", "ignore")
    ch, buf = buf[0], buf[1:]
    return ch
buf = ""
def render():
    rows = ["? Which color do you like?", "", "Question", RULE, "", "Question 1/1: Which color do you like?", ""]
    rows += [("> " if i == sel else "  ") + str(i + 1) + ". " + o for i, o in enumerate(opts)]
    rows += ["", "  Your answer:"] + ["  " + w for w in words.split(chr(10))] + ["", "  enter Submit · esc Back"] if field else ["", "  ↑/↓ Navigate · enter " + ("Write-in" if sel == len(opts) - 1 else "Select") + " · esc Skip"]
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
        ch = key()
        if ch == chr(27):
            if field and (buf or select.select([0], [], [], 0.1)[0]) and key() == "[":
                seq = ""
                while not seq.endswith("~"):
                    seq += key()
                paste = seq == "200~"
                continue
            if not field and (buf or select.select([0], [], [], 0.1)[0]):
                key()
                sel = max(0, min(len(opts) - 1, sel + (1 if key() == "B" else -1)))
                render()
                continue
            if field:
                field, words = False, ""
                render()
                continue
            done("skipped")
        if field:
            if ch == chr(13) and not paste:
                done(words)
            words += chr(10) if ch == chr(13) else ch
        elif ch == chr(13) or (ch in "123456789" and int(ch) <= len(opts)):
            sel = sel if ch == chr(13) else int(ch) - 1
            if sel < len(opts) - 1:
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

  const OPEN = "enter Submit";
  async function answer(label: string, content: string, { options = "Red,Green,Blue", before }: { options?: string; before?: string } = {}): Promise<string> {
    const session = `agy-question-${label}-${process.pid}`;
    const pane = () => tmuxRun(["capture-pane", "-p", "-J", "-t", `${session}:0.0`]).stdout;
    tmuxRun(["new-session", "-d", "-s", session, "-x", "150", "-y", "40", `python3 ${script} ${options}; sleep 60`]);
    try {
      await pollUntil(() => pane().includes("esc Skip"), "the menu");
      if (before !== undefined) {
        tmuxRun(["send-keys", "-t", `${session}:0.0`, "4"]);
        await pollUntil(() => pane().includes(OPEN), "the field");
        if (before) tmuxRun(["send-keys", "-t", `${session}:0.0`, "-l", before]);
        if (before) await pollUntil(() => pane().includes(before.trim()), "the draft");
      }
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

  test("the write-in row's own number is the person's words, or the option of that name", async () => {
    expect(await answer("number", "4")).toBe("4");
    expect(await answer("numbered", "4", { options: "2,4,8" })).toBe("4");
  }, 60_000);

  test.each([["nine", "Alpha,Bravo,Charlie,Delta,Echo,Foxtrot,Golf,Hotel,India"], ["ten", "Alpha,Bravo,Charlie,Delta,Echo,Foxtrot,Golf,Hotel,India,Juliet"]])("a write-in row numbered above 9 is walked to, never typed as two digits (%s options)", async (label, options) => {
    expect(await answer(`${label}-typed`, "please use teal instead", { options })).toBe("please use teal instead");
    expect(await answer(`${label}-card`, JSON.stringify({ __cc_poll: true, text: "teal", display: "teal" }), { options })).toBe("teal");
  }, 90_000);

  test("an option numbered above 9 is answered by its label, typed, numbered or clicked", async () => {
    const options = "Alpha,Bravo,Charlie,Delta,Echo,Foxtrot,Golf,Hotel,India,Juliet";
    expect(await answer("tenth-label", "juliet", { options })).toBe("Juliet");
    expect(await answer("tenth-number", "10", { options })).toBe("Juliet");
    expect(await answer("tenth-click", JSON.stringify({ __cc_poll: true, keys: ["10"], display: "Juliet" }), { options })).toBe("Juliet");
    expect(await answer("tenth-only-pick", JSON.stringify({ __cc_poll: true, keys: ["10", "Right", "Enter"], display: "Juliet", multi: true }), { options })).toBe("Juliet");
    expect(await answer("ninth", "india", { options })).toBe("India");
  }, 90_000);

  test("several picks that include an option above 9 press nothing", async () => {
    const menu = { question: "Which?", options: [...Array.from({ length: 10 }, (_, i) => ({ label: `Option ${i + 1}` })), { label: "Write-in..." }], multiSelect: true, askUserQuestion: true };
    expect(planLine(menu, { keys: ["2", "10", "Right", "Enter"], display: "Option 2, Option 10", multi: true })).toEqual({ refuse: "above-nine" });
  });

  test("a field left open and empty takes the words, and a named option is still picked", async () => {
    expect(await answer("open-words", "teal", { before: "" })).toBe("teal");
    expect(await answer("open-named", "green", { before: "" })).toBe("Green");
    expect(await answer("open-card", JSON.stringify({ __cc_poll: true, keys: ["2"], display: "Green" }), { before: "" })).toBe("Green");
  }, 90_000);

  test("words an earlier attempt left in the field are sent once", async () => {
    expect(await answer("own", "teal", { before: "teal" })).toBe("teal");
  }, 60_000);

  test.each([["typed", "teal", "maybe "], ["named", "green", "maybe "], ["card", '{"__cc_poll":true,"text":"teal","display":"teal"}', "1. maybe"], ["click", '{"__cc_poll":true,"keys":["2"],"display":"Green"}', "maybe "]])(
    "someone's draft in the field holds the answer (%s)", async (label, content, before) => {
      const sent = answer(`draft-${label}`, content, { before });
      expect((await sent.then(() => null, (e) => e))?.message).toContain("waiting for a human answer");
    }, 60_000);
});
