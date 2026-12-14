import { describe, expect, test } from "bun:test";
import { CLOUD_AGENT_PROVIDERS, signedOutAgents } from "@codecast/shared/contracts";
import { inputGuard } from "./daemon.js";

// ct-110976: a Codex session held at its login screen told the person to run
// plain `codex login`. That sign-in sends the browser to an OpenAI page whose
// redirect is the session machine's own localhost, so it cannot finish from a
// browser on any other device (replay rp-38906: the authorize link with
// redirect_uri=http://localhost…, then the device-code page twice, two minutes
// held). The step codecast names must be the code-based sign-in, which
// finishes from any device, read from the one shared provider definition.

const SIGNED_OUT = `  Welcome to Codex, OpenAI's command-line coding agent

  Choose how you want to use Codex.

> 1. Sign in with ChatGPT
     Usage included with Plus, Pro, Business, and Enterprise plans

  2. Sign in with Device Code
     Sign in from another device with a one-time code

  3. Sign in another way
     Use an API key or another provider

  Press enter to continue`;

const ANY_DEVICE = CLOUD_AGENT_PROVIDERS.codex.login!.headlessArgv!.join(" ");

describe("a signed-out Codex names the sign-in that finishes on any device", () => {
  test("the code-based sign-in is codex login --device-auth", () => {
    expect(ANY_DEVICE).toBe("codex login --device-auth");
  });

  test("a message held at the login screen names the code-based sign-in", async () => {
    let caught: any;
    try { await inputGuard(async () => SIGNED_OUT)(); } catch (err) { caught = err; }
    expect(caught?.holdReason).toContain(`\`${ANY_DEVICE}\``);
  });

  test("a machine whose Codex is signed out is reported with the code-based sign-in", () => {
    expect(signedOutAgents([{ provider: "codex", cli_signed_out: true }])).toEqual([{ agent: "codex", login: ANY_DEVICE }]);
  });
});
