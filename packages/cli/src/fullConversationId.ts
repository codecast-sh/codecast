import { withSessionIdHint } from "./argChecks.js";
import { cliFetchRead } from "./cliHttp.js";

/** A session's full conversation id from the short or full one people type. One that names no session exits with the server's words, an empty one before it is asked. */
export async function fullConversationId(at: { siteUrl: string; apiToken: string | undefined }, ref: string): Promise<string> {
  if (!ref.trim()) {
    console.error("Error: the session id is empty");
    process.exit(1);
  }
  const response = await cliFetchRead(`${at.siteUrl}/cli/read`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ api_token: at.apiToken, conversation_id: ref, start_line: 1, end_line: 1 }),
  });
  const result = await response.json();
  if (result.error) {
    console.error(`Error: ${withSessionIdHint(result.details ? `${result.error}: ${result.details}` : result.error)}`);
    process.exit(1);
  }
  return result.conversation?.id ?? ref;
}
