// Reaching the message composer from outside it. The composer lives deep inside
// MessageInput; anything that wants to hand the user back to it (the compose.focus
// shortcut, the quote rail's "Write reply" / "Send" actions) goes through here so
// there is ONE way to find it and ONE way to submit it.
//
// The textarea carries `data-chat-input`; submitting goes through its own <form>,
// so the send path is exactly the one Enter takes — including the review batch
// that handleSubmit auto-attaches.

function composerInput(): HTMLTextAreaElement | null {
  if (typeof document === "undefined") return null;
  return document.querySelector<HTMLTextAreaElement>("[data-chat-input]");
}

export function focusComposer(): boolean {
  const el = composerInput();
  if (!el) return false;
  el.focus();
  el.scrollIntoView({ block: "nearest" });
  return true;
}

// Sent at a conversation pane's <main data-cc-conversation>; ConversationView
// answers by jumping to the latest turn.
export const LATEST_TURN_EVENT = "cc:latest-turn";

// Back to where the person acts on the conversation on stage: its latest turn
// and its composer. The focused stage cell's conversation when the stage is
// split, else the one conversation on screen. Opening the session that is
// already open (its rail row clicked again) lands here.
export function returnToLatest(): void {
  if (typeof document === "undefined") return;
  const pane =
    document.querySelector<HTMLElement>(".stage-cell--focused [data-cc-conversation]") ??
    document.querySelector<HTMLElement>("[data-cc-conversation]");
  pane?.dispatchEvent(new Event(LATEST_TURN_EVENT, { bubbles: true }));
  const input = pane?.querySelector<HTMLTextAreaElement>("[data-chat-input]") ?? composerInput();
  input?.focus();
}
