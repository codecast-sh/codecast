// How a `cast` call names the agent session it comes from, so the server can
// apply a session's no-memory setting (convex/convex/lib/noMemory.ts). Two
// headers, set in one place by the CLI's HTTP layer (cliHttp.ts): the agent's
// own session uuid and the conversation id its harness exported. Both come
// from the environment the agent handed its shell, so a person's own terminal
// sends neither. A claim, not a proof: it is how the server knows which
// session is asking, and it is not a sandbox.
export const CALLER_SESSION_HEADER = "x-codecast-session";
export const CALLER_CONVERSATION_HEADER = "x-codecast-conversation";

/** The headers for a caller known by `session` and/or `conversation`; empty for none. */
export function callerHeaders(ref: { session?: string | null; conversation?: string | null }): Record<string, string> {
  const session = ref.session?.trim();
  const conversation = ref.conversation?.trim();
  return {
    ...(session ? { [CALLER_SESSION_HEADER]: session } : {}),
    ...(conversation ? { [CALLER_CONVERSATION_HEADER]: conversation } : {}),
  };
}
