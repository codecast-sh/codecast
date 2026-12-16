// `cast text <me|@handle> "<msg>"`: an agent texts a person from codecast's
// number: its own person, or a teammate who paired a phone. The backend
// (/cli/text/send, convex channels/textRail.ts) resolves the handle on the
// caller's teams, refuses when the person has not paired, texted STOP or
// turned off teammates' agents, and this command prints that refusal as it
// came. The person's reply comes back into the session that texted.

import type { Command } from "commander";
import { apiPost, type PublishDeps } from "./castApi.js";
import { stdinText } from "./sendBody.js";
import { fmt } from "./colors.js";
import { commandGroup } from "./commandGroupLookup.js";

export const TEXT_SEND_PATH = "/cli/text/send";

type Post = (path: string, body: Record<string, unknown>) => Promise<any>;

/** Sends the text and says what happened: the line to print, and whether it went. */
export async function textPerson(post: Post, to: string, text: string, sessionId: string | null): Promise<{ ok: boolean; line: string }> {
  const who = to.trim();
  if (!who) return { ok: false, line: "Say who: me, or a teammate's @handle" };
  const body = text.trim();
  if (!body) return { ok: false, line: "Nothing to send: pass the text, or '-' with a heredoc" };
  const result = await post(TEXT_SEND_PATH, { to: who, body, ...(sessionId ? { session_id: sessionId } : {}) });
  if (result?.ok) {
    const them = result.to && result.to !== "me" ? result.to : "your person";
    return { ok: true, line: `texted ${them}${sessionId ? "; their reply comes back to this session" : ""}` };
  }
  return { ok: false, line: `Not sent: ${result?.error ?? "the server gave no reason"}` };
}

export function registerTextCommand(program: Command, deps: PublishDeps): void {
  program
    .command("text")
    .description(commandGroup("text").description)
    .argument("<who>", "me (your own person), or a teammate's @handle")
    .argument("[text...]", stdinText("What to text, short enough to read on a phone"))
    .action(async (who: string, parts: string[]) => {
      const post: Post = (path, body) => apiPost(deps, path, body, { exitOnError: false });
      const { ok, line } = await textPerson(post, who, (parts ?? []).join(" "), deps.detectCurrentSessionId());
      if (!ok) {
        console.error(line);
        process.exit(1);
      }
      console.log(fmt.muted(line));
    });
}
