import { PRESENCE_REQUIRED } from "@codecast/shared/contracts/secrets";

/**
 * The person-facing reason inside a server refusal: the last refusal in a
 * (possibly nested, convCommand-wrapped) Convex error message, minus the
 * client tag, request id, stack frames and routing context. "Not authorized"
 * reads as the session access it is.
 */
export function dispatchRefusalReason(message: string, fallback = "rejected by the server"): string {
  const reason =
    message
      .split(/Uncaught (?:Convex)?Error:/)
      .pop()
      ?.split("\n")[0]
      ?.replace(/\s+at\s+(?:async\s+)?\S+\s+\(.*$/, "")
      .replace(/\s+Called by client.*$/, "")
      .replace(`${PRESENCE_REQUIRED}: `, "")
      .trim() || fallback;
  return /not authorized/i.test(reason) ? "you don't have access to that session" : reason;
}

// Actions whose own name reads as something else in a sentence: "Keep temporary didn't go through" says the opposite of the Keep pressed.
const ACTION_WORDS: Record<string, string> = {
  keepTemporary: "Keep",
  markTemporary: "Make temporary",
  setTemporaryIdle: "Idle limit",
};

/** An action's name as the failure toast says it: "sendMessage" reads "Send message". */
export function dispatchActionWords(action: string): string {
  return ACTION_WORDS[action] ?? action
    .replace(/([A-Z])/g, " $1")
    .toLowerCase()
    .trim()
    .replace(/^./, (c) => c.toUpperCase());
}
