/**
 * What an ArgumentValidationError says is wrong ("Object contains extra field
 * `x` that is not in the validator.", "Value does not match validator. Path:
 * .kind"), without the dump of the call's arguments Convex appends to it
 * (Object:, Value:, Validator:). The dump holds every argument the call
 * carried, an api token and a secret's value included, so the text a CLI
 * route answers, a log line or a UI shows is this sentence and never the raw
 * message. Null when the error is not an argument validation error.
 */
export function argumentValidationProblem(err: unknown): string | null {
  const text = String((err as any)?.message ?? err ?? "");
  const at = text.indexOf("ArgumentValidationError");
  if (at < 0) return null;
  return text
    .slice(at + "ArgumentValidationError".length)
    .replace(/^:\s*/, "")
    .split(/\n\s*\n|\s(?:Object|Value|Validator):/)[0]
    .replace(/\s+/g, " ")
    .trim();
}

/**
 * The code a ConvexError carries when it is the product turning a request
 * down for a reason the person can act on (that login is the machine's own,
 * that daemon is offline), which the page shows them as its message. The
 * web client still logs the failed call as a console error; replay issue
 * filing skips a line whose error data carries this code, and only that
 * one, so every other ConvexError keeps filing (eg-6441).
 */
export const REFUSED_CODE = "REFUSED";

/**
 * Human-readable message from a thrown Convex error. The client wraps every
 * server throw as "[CONVEX M(fn:name)] [Request ID: …] Server Error\nUncaught
 * Error: <the actual message>\n    at handler (…)" — none of which belongs in
 * a UI. Returns the actual message; a ConvexError with structured data
 * returns its .message.
 */
export function humanizeConvexError(err: unknown, fallback = "Something went wrong"): string {
  const data = (err as any)?.data;
  if (data && typeof data === "object" && typeof data.message === "string") return data.message;
  const refused = argumentValidationProblem(err);
  if (refused !== null) return refused || fallback;
  let msg = String((err as any)?.message ?? err ?? "");
  // Drop the stack tail.
  msg = msg.split(/\n\s*at\s/)[0];
  // Drop the client wrapper prefix line(s) and the "Uncaught Error:" lead. A
  // throw that crossed a ctx.runMutation hop (every chat write rides
  // dispatch.dispatch) arrives with one lead per hop, its structured data
  // flattened into the text of the outer one — so strip every lead, then
  // read the message back out of the JSON the inner ConvexError became.
  // String(err) puts the error's own name ahead of the wrapper, so a lead can come first too.
  const LEADS = /^(\s*(Uncaught\s+)?(Convex|ArgumentValidation)?Error:\s*)+/i;
  msg = msg.replace(LEADS, "");
  // The web client tags the call ("[CONVEX M(fn)]"); ConvexHttpClient, the
  // CLI's, starts at the request id.
  msg = msg.replace(/^(\[CONVEX [^\]]*\]\s*)?(\[Request ID: [^\]]*\]\s*)?Server Error\s*/i, "");
  msg = msg.replace(LEADS, "");
  msg = msg.trim();
  if (msg.startsWith("{")) {
    try {
      const parsed = JSON.parse(msg);
      if (typeof parsed?.message === "string") return parsed.message;
    } catch {
      // Not JSON after all: the text is the message.
    }
  }
  return msg || fallback;
}

/**
 * The one line a CLI prints for a server error. Same as humanizeConvexError,
 * after redacting the api_token: an ArgumentValidationError dumps the whole
 * args object, token included (`api_token: "…"` or `"api_token":"…"`), and
 * the line must not carry it into a terminal, a transcript or `cast read`.
 */
export function cliErrorMessage(raw: unknown): string {
  const text = String((raw as any)?.message ?? raw ?? "").replace(/("?api_token"?\s*:\s*)"[^"]*"/g, '$1"***"');
  return humanizeConvexError(text, "Unknown error");
}

/**
 * Convex shed the call for its load: its cap on concurrent functions, or a request that expired in its queue. The
 * function never ran. A CLI route relays only the message (convex lib/cliErrorStatus.ts answers a throw as a 500
 * carrying its message), so the messages count as well as the codes. Convex's runtime failing to hand the call a clean
 * isolate ran nothing either, and ended ct-111214's Merge round 15th in line. It says "not now", never "not this".
 * The CLI resends such a call (cliHttp isLoadShed) and the server resumes a run whose station it kept from starting
 * (lineWords machineDeathOf): both read this one pattern.
 */
export const LOAD_SHED = /TooManyConcurrentRequests|ExpiredInQueue|Too many concurrent requests|Selected isolate was not clean/;

export function isLoadShed(err: unknown): boolean {
  return LOAD_SHED.test(err instanceof Error ? err.message : String(err));
}
