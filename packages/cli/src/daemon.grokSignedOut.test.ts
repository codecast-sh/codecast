import { describe, expect, test } from "bun:test";
import { agentAtLoginScreen, classifyLivePaneFor } from "./tmuxPaneState.js";
import { inputGuard } from "./daemon.js";

// grok 1.0.88 after xAI revoked its refresh token: it empties ~/.grok/auth.json
// and draws a device-code sign-in. Captured from jx71x5f (2026-11-18), where the
// daemon read it as an unknown pane and retried a message for minutes.
const SIGNED_OUT = `
                                                     ⠀⠀⠀⣠⣾⠿⠛⠛⠛⠛⢀⡴⠁⠀
                                                     ⠀⠀⣼⡟⠁⠀⠀⠀⢀⡴⠻⣿⡀⠀
                                  Approve in your browser to finish signing in.
                                                    DBHE-S5FR
                                     Make sure your browser shows this code.
                                            Click to copy sign-in URL
                                                  Show full URL
                                              Waiting for approval…
                                                  ctrl+q  quit`;

// The same sign-in once its code expired with nobody approving it (grok 1.0.106,
// jx75eyc, 2026-12-27). The composer under the menu read as ready, so a message
// was typed into it three times and given up on.
const CODE_EXPIRED = `
  main ~/src/codecast
                                                     ⠀⠀⠀⣠⣾⠿⠛⠛⠛⠛⢀⡴⠁⠀
                          Device code expired. Run \`grok login --device-auth\` again.

                                       Sign in with Grok            l
                                       Quit                         q


 ╭──────────────────────────────────────────────────────────────────────────────────────────────────╮
 │ ❯ Type a message…                                                                                │
 ╰──────────────────────────────────────────────────────────────── Grok 4.6 (high) · always-approve ─╯

                                                                             Grok Build  1.0.106 [stable]`;

describe("grok at its login screen", () => {
  test("reads as grok signed out", () => {
    expect(agentAtLoginScreen(SIGNED_OUT)).toBe("grok");
    expect(classifyLivePaneFor("grok", SIGNED_OUT)).toBe("signed_out");
  });

  test("delivery holds with grok's login step", async () => {
    let caught: any;
    try { await inputGuard(async () => SIGNED_OUT)(); } catch (err) { caught = err; }
    expect(caught?.holdReason).toContain("grok login");
  });

  test("reads as grok signed out once the device code expired", async () => {
    expect(agentAtLoginScreen(CODE_EXPIRED)).toBe("grok");
    expect(classifyLivePaneFor("grok", CODE_EXPIRED)).toBe("signed_out");
    let caught: any;
    try { await inputGuard(async () => CODE_EXPIRED)(); } catch (err) { caught = err; }
    expect(caught?.holdReason).toContain("grok login");
  });

  test("a signed-in grok that talks about the menu still takes messages", () => {
    const quoted = CODE_EXPIRED.replace(/(Quit +q)\n/, "$1\n\n  That menu is what an expired code leaves behind.\n");
    expect(quoted).not.toBe(CODE_EXPIRED);
    expect(agentAtLoginScreen(quoted)).toBeNull();
    expect(classifyLivePaneFor("grok", quoted)).toBe("idle");
  });
});
