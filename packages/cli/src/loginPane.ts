// What a `claude auth login` pane printed, read by the daemon's sign-in flows.

/** True once `claude auth login` has said it signed in. */
export function loginPaneSucceeded(pane: string): boolean {
  return /login successful/i.test(pane);
}

// The last meaningful line of the dying pane — the CLI's own error is the most
// honest "why" we can report ("Login cancelled", a network error, …).
export function summarizeLoginPaneTail(pane: string): string | null {
  const lines = pane
    .split("\n")
    .map((l) => l.replace(/\s+/g, " ").trim())
    .filter((l) => l.length > 0);
  // The CLI writes its error on the prompt's own line ("Paste code here if
  // prompted > Login failed: …"); the prompt alone says nothing.
  const tail = lines[lines.length - 1]?.replace(/^.*paste code here if prompted >\s*/i, "");
  if (!tail) return null;
  // A refused code: it was mistyped, already used, or expired (they last minutes).
  if (/login failed: request failed with status code 400/i.test(tail)) {
    return "Claude refused that code. Codes work once and expire within minutes; open the sign-in page again for a fresh one.";
  }
  return tail.slice(0, 160);
}
