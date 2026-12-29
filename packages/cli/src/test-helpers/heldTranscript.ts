// A transcript that ends at the last message the server held, for the temporary-session cleanup tests: the only kind whose file may go.

/** The id a tombstone names in these tests. The Codex parser builds ids from the item's own, so a Claude row with the same id lets one tombstone
 *  match a file of either agent. On a real machine one message sits in one agent's transcript. */
export const HELD_UUID = "codex-message-held";

/** The rows of `file`, by its name: a Codex rollout or a Claude transcript, one message written at `at`. */
export function heldText(file: string, at: Date | number): string {
  const timestamp = new Date(at).toISOString();
  const row = file.includes("rollout-")
    ? { type: "response_item", timestamp, payload: { type: "message", id: "held", role: "user", content: [{ type: "input_text", text: "hello" }] } }
    : { type: "user", uuid: HELD_UUID, timestamp, message: { role: "user", content: "hello" } };
  return `${JSON.stringify(row)}\n`;
}
