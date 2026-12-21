import { describe, expect, test } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { injectViaTmux } from "./daemon.js";
import { tmuxRun } from "./tmux.js";
import { hasBinary } from "./test-helpers/binaryProbe.js";

// End-to-end regression for the "211" bug (root-caused 2026-06-27 against Claude Code).
//
// Answering a multi-question AskUserQuestion with a mix of menu picks and a custom
// ("Other") free-text answer used to: (1) Escape mid-loop, declining the WHOLE poll, then
// (2) dribble the remaining option digits ("2","1","1") into the reopened prompt box. The
// fix: a free-text answer declines the menu exactly ONCE (Escape) and types the answer; the
// leftover option digits are never sent.
//
// This drives the REAL injectViaTmux against a fake menu that, on Escape, captures every
// byte typed afterward — so we can assert the answer lands AND that no stray option digits
// follow it. Needs tmux + python3; skips (not fails) where they're unavailable.

// hasBinary, not a bare `which` in a try/catch: a probe that fails to spawn
// under load is not evidence that the binary is missing, and skipping on it
// turns this suite into a green run that tested nothing (ct-49770).
const CAN_RUN = hasBinary("tmux") && hasBinary("python3");

// A fake interactive menu that mirrors the Claude TUI's alt-screen + raw mode. On Escape it
// leaves the alt screen, prints DECLINED, then echoes everything typed for the next ~2s as
// CAPTURED=[...] (CR/LF made visible). Digits are kept verbatim so a dribble would show.
const FAKE_MENU = `
import sys, tty, termios, select
ESC = chr(27)
CR = chr(13) + chr(10)
ALT_ON = ESC + "[?1049h"
ALT_OFF = ESC + "[?1049l"
CLEAR = ESC + "[2J" + ESC + "[H"
CURSOR = chr(0x276f)
# Claude Code draws a "Type something." row under every question menu; it is
# what tells the agent's menu from the terminal's own dialogs.
options = ["Alpha", "Bravo", "Charlie", "Type something."]
sel = 0
def render():
    parts = [CLEAR, "Which option?" + CR]
    for i, o in enumerate(options):
        mark = CURSOR if i == sel else " "
        parts.append(mark + " " + str(i + 1) + ". " + o + CR)
    parts.append("Enter to select / up down to navigate / Esc to cancel" + CR)
    sys.stdout.write("".join(parts))
    sys.stdout.flush()
fd = sys.stdin.fileno()
old = termios.tcgetattr(fd)
try:
    tty.setraw(fd)
    sys.stdout.write(ALT_ON)
    sys.stdout.flush()
    render()
    while True:
        ch = sys.stdin.read(1)
        if ch in ("1", "2", "3", "4"):
            sel = int(ch) - 1
            render()
        elif ch == chr(13) or ch == chr(10):
            pass
        elif ch == ESC:
            sys.stdout.write(ALT_OFF + "DECLINED" + CR)
            sys.stdout.flush()
            captured = ""
            while True:
                r, _, _ = select.select([fd], [], [], 2.0)
                if not r:
                    break
                c = sys.stdin.read(1)
                if not c:
                    break
                captured += c
            shown = captured.replace(chr(13), "<CR>").replace(chr(10), "<LF>")
            sys.stdout.write("CAPTURED=[" + shown + "]" + CR)
            sys.stdout.flush()
            break
finally:
    termios.tcsetattr(fd, termios.TCSADRAIN, old)
`;

function killSessionQuiet(session: string): void {
  tmuxRun(["kill-session", "-t", session]);
}
function capture(target: string): string {
  return tmuxRun(["capture-pane", "-p", "-J", "-t", target, "-S", "-80"]).stdout;
}
const sleep = (ms: number) => new Promise(r => setTimeout(r, ms));

async function waitFor(fn: () => boolean, timeoutMs: number): Promise<boolean> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (fn()) return true;
    await sleep(150);
  }
  return fn();
}

describe.skipIf(!CAN_RUN)("injectViaTmux poll: a free-text answer declines once, no digit dribble", () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "cc-decline-test-"));
  const pyPath = path.join(tmpDir, "fakemenu.py");
  fs.writeFileSync(pyPath, FAKE_MENU);

  async function runPayload(label: string, payload: object): Promise<string> {
    const session = `cc-decline-${label}-${process.pid}`;
    const target = `${session}:0.0`;
    killSessionQuiet(session);
    tmuxRun(["new-session", "-d", "-s", session, "-x", "120", "-y", "40", `python3 ${pyPath}; echo __DONE__; sleep 60`]);
    try {
      const menuUp = await waitFor(() => capture(target).includes("Which option?"), 10_000);
      expect(menuUp).toBe(true);
      await injectViaTmux(target, JSON.stringify(payload));
      const done = await waitFor(() => capture(target).includes("CAPTURED="), 10_000);
      expect(done).toBe(true);
      return capture(target);
    } finally {
      killSessionQuiet(session);
    }
  }

  // What the web sends today for a custom answer: prose in `text`, no menu keys.
  test(
    "text-only payload: menu is declined and the answer is typed",
    async () => {
      const out = await runPayload("text", { __cc_poll: true, text: "useZEBRAintro" });
      expect(out).toContain("DECLINED");
      const captured = out.match(/CAPTURED=\[([^\]]*)\]/)?.[1] ?? "";
      expect(captured).toContain("ZEBRA");
      // No menu keystrokes exist in this payload, so nothing but the answer is typed.
      expect(captured.replace(/<CR>|<LF>/g, "")).not.toMatch(/\d/);
    },
    30_000,
  );

  // The exact pre-fix shape that produced "211": one Other step plus trailing option
  // digits. The fix must decline once, type the Other text, and send NONE of the digits.
  test(
    "old embedded-text shape: the trailing option digits never dribble in",
    async () => {
      const out = await runPayload("steps", {
        __cc_poll: true,
        steps: [{ key: "5", text: "useZEBRAintro" }, { key: "2" }, { key: "1" }, { key: "1" }],
      });
      expect(out).toContain("DECLINED");
      const captured = out.match(/CAPTURED=\[([^\]]*)\]/)?.[1] ?? "";
      expect(captured).toContain("ZEBRA");
      // The "2","1","1" steps must NOT be replayed after the decline (the "211" bug).
      expect(captured.replace(/<CR>|<LF>/g, "")).not.toMatch(/\d/);
    },
    30_000,
  );
});

// The terminal's own confirmation ("This session belongs to another account",
// Enter to continue / Esc to cancel) is not the agent's menu: Escape there is
// Cancel. A card's typed words used to be driven as Escape then paste, which
// cancelled the session the person meant to continue (ct-112152). On such a
// dialog words that name an option press it, and any other words are held,
// as the composer's would be; nothing is typed into the dialog.
const FAKE_CONFIRM = `
import sys, tty, termios
ESC = chr(27)
CR = chr(13) + chr(10)
fd = sys.stdin.fileno()
old = termios.tcgetattr(fd)
try:
    tty.setraw(fd)
    # A real dialog sits at the bottom of the pane, where the parser reads it.
    sys.stdout.write(CR * 34 + "This session belongs to another account" + CR + CR + "Press Enter to continue, Esc to cancel" + CR)
    sys.stdout.flush()
    typed = ""
    while True:
        ch = sys.stdin.read(1)
        if ch == chr(13) or ch == chr(10):
            sys.stdout.write("CONFIRMED TYPED=[" + typed + "]" + CR)
            sys.stdout.flush()
            break
        if ch == ESC:
            sys.stdout.write("CANCELLED" + CR)
            sys.stdout.flush()
            break
        typed += ch
finally:
    termios.tcsetattr(fd, termios.TCSADRAIN, old)
`;

describe.skipIf(!CAN_RUN)("injectViaTmux poll: typed words on a terminal confirmation never press Escape", () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "cc-confirm-test-"));
  const pyPath = path.join(tmpDir, "fakeconfirm.py");
  fs.writeFileSync(pyPath, FAKE_CONFIRM);

  async function withDialog(label: string, run: (target: string) => Promise<void>): Promise<void> {
    const session = `cc-confirm-${label}-${process.pid}`;
    const target = `${session}:0.0`;
    killSessionQuiet(session);
    tmuxRun(["new-session", "-d", "-s", session, "-x", "120", "-y", "40", `python3 ${pyPath}; echo __DONE__; sleep 60`]);
    try {
      expect(await waitFor(() => capture(target).includes("Esc to cancel"), 10_000)).toBe(true);
      await run(target);
    } finally {
      killSessionQuiet(session);
    }
  }

  test(
    "words that name no option are held: the dialog stays up and nothing is typed",
    async () => {
      await withDialog("hold", async (target) => {
        const sent = injectViaTmux(target, JSON.stringify({ __cc_poll: true, text: "please keep going with the session", display: "please keep going with the session" }));
        // Held on the dialog, as the same words typed in the composer would be.
        const error = await sent.then(() => null, (e) => e);
        expect(error?.constructor?.name).toBe("InputBlockedError");
        await sleep(1000);
        const out = capture(target);
        expect(out).not.toContain("CANCELLED");
        expect(out).not.toContain("CONFIRMED");
        expect(out).not.toContain("keep going");
        expect(out).toContain("This session belongs to another account");
      });
    },
    30_000,
  );

  test(
    "\"continue\" confirms the dialog",
    async () => {
      await withDialog("continue", async (target) => {
        await injectViaTmux(target, JSON.stringify({ __cc_poll: true, text: "continue", display: "continue" }));
        expect(await waitFor(() => capture(target).includes("CONFIRMED"), 10_000)).toBe(true);
        expect(capture(target)).toContain("CONFIRMED TYPED=[]");
        expect(capture(target)).not.toContain("CANCELLED");
      });
    },
    30_000,
  );
});
