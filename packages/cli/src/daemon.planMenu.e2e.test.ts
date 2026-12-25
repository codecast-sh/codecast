import { describe, expect, test } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { injectViaTmux } from "./daemon.js";
import { LateAnswerError } from "./lateAnswer.js";
import { tmuxRun } from "./tmux.js";
import { hasBinary } from "./test-helpers/binaryProbe.js";
import { NOT_PLAN_MENUS, numberedPlan, PLAN_MENUS, planPane } from "./test-helpers/planMenuFixtures.js";

// The plan card's answer against a real tmux pane. A stand-in program (never
// the claude binary) paints a plan menu from a fixture and, like Claude Code's
// menu, takes a digit as a pick: it then ends and prints which line was picked.
// The card sends the numbers it has always sent, so the three-line menus are
// where "3" used to pick "Tell Claude what to change" for "Start (keep context)".
// Needs tmux and python3; skips where either is missing.
const CAN_RUN = hasBinary("tmux") && hasBinary("python3");

const STAND_IN = `
import sys, tty, termios
ESC = chr(27)
CR = chr(13) + chr(10)
rows = open(sys.argv[2], encoding="utf-8").read().split(chr(10))
labels = {}
for row in rows:
    t = row.strip().lstrip(chr(0x276f)).strip()
    if len(t) > 2 and t[0].isdigit() and t[1] == ".":
        labels[t[0]] = t[2:].strip()
fd = sys.stdin.fileno()
old = termios.tcgetattr(fd)
try:
    tty.setraw(fd)
    sys.stdout.write(ESC + "[?1049h" + ESC + "[2J" + ESC + "[H" + CR.join(rows) + CR)
    sys.stdout.flush()
    while True:
        ch = sys.stdin.read(1)
        if ch in labels:
            sys.stdout.write(ESC + "[?1049l" + "PICKED=" + ch + " " + labels[ch] + CR)
            sys.stdout.flush()
            break
finally:
    termios.tcsetattr(fd, termios.TCSADRAIN, old)
`;

const capture = (target: string) => tmuxRun(["capture-pane", "-p", "-J", "-t", target, "-S", "-80"]).stdout;
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
async function waitFor(fn: () => boolean, timeoutMs: number): Promise<boolean> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (fn()) return true;
    await sleep(150);
  }
  return fn();
}

const SENT = {
  clear: { __cc_poll: true, keys: ["1"], display: "Start (clear context)" },
  keep: { __cc_poll: true, keys: ["3"], display: "Start (keep context)" },
} as const;

describe.skipIf(!CAN_RUN)("injectViaTmux: a plan card's start answer on a real pane", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "cc-plan-menu-"));
  const script = path.join(dir, "plan-menu.py");
  fs.writeFileSync(script, STAND_IN);
  let n = 0;
  let lastRefusal: string | null = null;

  /** The line the stand-in reports picked, or null when the menu was still up after the answer. */
  async function answer(screen: string, body: object): Promise<string | null> {
    const session = `cc-plan-${process.pid}-${n++}`;
    const target = `${session}:0.0`;
    const file = path.join(dir, `${session}.txt`);
    fs.writeFileSync(file, screen);
    tmuxRun(["new-session", "-d", "-s", session, "-x", "120", "-y", "40", `python3 ${script} x ${file}; echo __DONE__; sleep 60`]);
    try {
      expect(await waitFor(() => capture(target).includes("Would you like to proceed?"), 10_000)).toBe(true);
      const refused = await injectViaTmux(target, JSON.stringify(body)).then(() => null, (e: unknown) => e);
      if (refused) {
        // A refusal presses nothing: the menu is still up.
        expect(refused).toBeInstanceOf(LateAnswerError);
        expect(capture(target)).not.toContain("PICKED=");
        lastRefusal = (refused as LateAnswerError).reason;
        return null;
      }
      const done = await waitFor(() => capture(target).includes("PICKED="), 3_000);
      return done ? /PICKED=(.*)/.exec(capture(target))![1].trim() : null;
    } finally {
      tmuxRun(["kill-session", "-t", session]);
    }
  }

  const byName = (version: string, name: string) => PLAN_MENUS.find((m) => m.version === version && m.name === name)!;

  test("keep context on a menu with clear context first picks manually approve edits", async () => {
    const menu = byName("2.1.327", "clear context offered, default mode");
    expect(await answer(planPane(menu.rows), SENT.keep)).toBe("3 Yes, manually approve edits");
  }, 60_000);

  test("keep context on a three-line menu picks manually approve edits, not the change request", async () => {
    const menu = byName("2.1.358", "three lines, no clear context (inferred)");
    expect(await answer(planPane(menu.rows), SENT.keep)).toBe("2 Yes, manually approve edits");
  }, 60_000);

  test("clear context never picks a line that loosens permissions, on a menu that offers it and on one that does not", async () => {
    expect(await answer(planPane(byName("2.1.327", "clear context offered, bypass permissions").rows), SENT.clear)).toBe("3 Yes, manually approve edits");
    expect(await answer(planPane(byName("2.1.358", "three lines, no clear context (inferred)").rows), SENT.clear)).toBe("2 Yes, manually approve edits");
  }, 60_000);

  // The pane is 40 rows high: of 45 steps the last ones sit right above the menu, as Claude scrolls a long plan.
  for (const rows of [
    ["Yes, and bypass permissions", "Yes, manually approve edits", "Tell Claude what to change"],
    ["Yes, clear context (12% used) and bypass permissions", "Yes, and bypass permissions", "Yes, manually approve edits", "Tell Claude what to change"],
  ]) {
    test(`a plan in numbered steps above ${rows.length} lines with bypass offered: every start picks manually approve edits`, async () => {
      const pane = planPane(rows, 0, numberedPlan(45)).split("\n").filter((l) => !l.startsWith("╌")).slice(-38).join("\n");
      for (const body of [SENT.keep, SENT.clear]) expect(await answer(pane, body)).toBe(`${rows.length - 1} Yes, manually approve edits`);
    }, 60_000);
  }

  test("a plan answer on a permission prompt is refused and picks nothing", async () => {
    const { screen } = NOT_PLAN_MENUS[0];
    expect(await answer(screen.replace(" Do you want to proceed?", " Would you like to proceed?"), SENT.keep)).toBeNull();
    expect(lastRefusal).toBe("no-keep-line");
  }, 60_000);
});
