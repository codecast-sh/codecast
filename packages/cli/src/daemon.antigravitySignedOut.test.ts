import { describe, expect, test } from "bun:test";
import { agentAtLoginScreen, classifyLivePaneFor } from "./tmuxPaneState.js";
import { inputGuard } from "./daemon.js";
import { deviceLabel } from "./remote/device.js";
import { isPaneHold } from "../../mobile/lib/terminal/terminalOffer";

// agy 1.6.4 started on a machine it is not signed in on. Captured whole from
// jx72p2qh (2026-12-25), where the first message waited a day behind it: the
// daemon read the menu as a question for a person and named no way on.
const SIGNED_OUT = `
     ▄▀▀▄
    ▀▀▀▀▀▀
   ▀▀▀▀▀▀▀▀
  ▄▀▀    ▀▀▄
 ▄▀▀      ▀▀▄

 Welcome to the Antigravity CLI. You are currently not signed in.

 Select login method:
 > 1. Continue with Google
   2. Use enterprise SSO

   ↑/↓ Navigate · enter Select
`;

describe("antigravity at its sign-in screen", () => {
  test("reads as antigravity signed out, wherever its cursor sits", () => {
    const second = SIGNED_OUT.replace(" > 1.", "   1.").replace("   2.", " > 2.");
    for (const pane of [SIGNED_OUT, second, SIGNED_OUT + "\n".repeat(30)]) {
      expect(agentAtLoginScreen(pane)).toBe("antigravity");
      expect(classifyLivePaneFor("antigravity", pane)).toBe("signed_out");
    }
  });

  test("delivery holds with the machine's name and agy's login step", async () => {
    let caught: any;
    try { await inputGuard(async () => SIGNED_OUT)(); } catch (err) { caught = err; }
    expect(caught?.holdReason).toContain("agy login");
    expect(caught?.holdReason).toContain(deviceLabel());
    expect(caught?.screen).toContain("Select login method");
    // The phone offers its live terminal on these words.
    expect(isPaneHold(caught?.holdReason)).toBe(true);
  });

  test("an agent that quotes the screen above its own composer is not signed out", () => {
    const quoted = `${SIGNED_OUT}\n────────────────\n> \n────────────────\n? for shortcuts`;
    expect(agentAtLoginScreen(quoted)).toBeNull();
    expect(classifyLivePaneFor("antigravity", quoted)).toBe("idle");
  });
});
