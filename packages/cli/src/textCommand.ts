// `cast text me "<msg>"`: an agent texts its own person from codecast's
// number. The backend (/cli/text/me, convex channels/textRail.ts) sends only
// to the token's own person's paired phone, so there is no recipient to name.
// It refuses when they have not paired a phone or texted STOP, and this
// command prints that refusal as it came.

import type { Command } from "commander";
import { apiPost, type PublishDeps } from "./castApi.js";
import { stdinText } from "./sendBody.js";
import { fmt } from "./colors.js";
import { commandGroup } from "./commandGroupLookup.js";

export const TEXT_ME_PATH = "/cli/text/me";

type Post = (path: string, body: Record<string, unknown>) => Promise<any>;

/** Sends the text and says what happened: the line to print, and whether it went. */
export async function textMe(post: Post, text: string, sessionId: string | null): Promise<{ ok: boolean; line: string }> {
  const body = text.trim();
  if (!body) return { ok: false, line: "Nothing to send: pass the text, or '-' with a heredoc" };
  const result = await post(TEXT_ME_PATH, { body, ...(sessionId ? { session_id: sessionId } : {}) });
  if (result?.ok) return { ok: true, line: "texted your person" };
  return { ok: false, line: `Not sent: ${result?.error ?? "the server gave no reason"}` };
}

export function registerTextCommand(program: Command, deps: PublishDeps): void {
  const text = program.command("text").description(commandGroup("text").description);
  text
    .command("me")
    .argument("[text...]", stdinText("What to text your person, short enough to read on a phone"))
    .description("Text your own person's paired phone from codecast's number")
    .action(async (parts: string[]) => {
      const post: Post = (path, body) => apiPost(deps, path, body, { exitOnError: false });
      const { ok, line } = await textMe(post, (parts ?? []).join(" "), deps.detectCurrentSessionId());
      if (!ok) {
        console.error(line);
        process.exit(1);
      }
      console.log(fmt.muted(line));
    });
}
