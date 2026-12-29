// Antigravity's question menu ends in a "Write-in..." row. Its number opens a text field under the options, Enter there
// submits what the field holds, and Escape goes back to the options and throws the text away (agy 1.6.4). While the field
// is open every key is text, a digit too. So a field is emptied of nobody's words: one holding a draft holds the answer.

import { writeInFieldOpen, writeInKey } from "./interactivePrompt.js";

/** How a terminal is read and typed into, whichever terminal it is. */
export type FieldIo = { read: () => Promise<string>; key: (key: string) => Promise<unknown>; type: (text: string) => Promise<unknown> };

const settle = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
const squash = (text: string) => text.replace(/\s+/g, "");

/** What the open field holds: "" when empty, null when no field is open. Text whose start has scrolled off reads as the rows on screen. */
export function writeInFieldText(pane: string): string | null {
  if (!writeInFieldOpen(pane)) return null;
  const top = [...pane.matchAll(/^[ \t>]*\d+[.)] Write-in(?:\.{3}|…)[ \t]*\n\s*Your answer:[ \t]*$/gm)].pop();
  const rows = top ? pane.slice(top.index + top[0].length) : pane;
  return rows.slice(0, rows.lastIndexOf("enter Submit")).trim();
}

/** The open field holds words that are not `words`: someone is writing there. */
export function holdsForeignDraft(pane: string, words: string | null): boolean {
  const text = writeInFieldText(pane);
  return !!text && squash(text) !== squash(words ?? "");
}

/**
 * Bring the menu back to its options, so an answer can press a number. "sent": the field already held exactly these words
 * (an earlier attempt stopped before Enter), and they are submitted. "draft": someone else's text is there, nothing pressed.
 */
export async function leaveWriteInField(io: FieldIo, words: string | null): Promise<"options" | "sent" | "draft"> {
  const pane = await io.read();
  const text = writeInFieldText(pane);
  if (text === null) return "options";
  if (holdsForeignDraft(pane, words)) return "draft";
  await io.key(text ? "Enter" : "Escape");
  await settle(500);
  if (text) return "sent";
  if (writeInFieldOpen(await io.read())) throw new Error("AGENT_STDIN_NOT_READY: the write-in field did not close");
  return "options";
}

/** The footer says what Enter does, and says this only while the write-in row is highlighted. */
const enterOpensField = (pane: string) => pane.split("\n").filter((row) => row.trim()).slice(-4).some((row) => /· enter Write-in · esc Skip\s*$/.test(row));

/** A number of two digits would press its first one, which submits that option. Such a row is walked to instead, and Enter waits until it is highlighted. */
async function openWriteInField(io: FieldIo, row: string): Promise<void> {
  if (row.length === 1) return void (await io.key(row));
  for (let step = 0; !enterOpensField(await io.read()); step++) {
    if (step >= Number(row)) throw new Error("AGENT_STDIN_NOT_READY: the write-in row could not be highlighted");
    await io.key("Down");
    await settle(150);
  }
  await io.key("Enter");
}

/** Answer the menu with words of the person's own. The menu shows its options (leaveWriteInField). */
export async function answerInWriteInField(io: FieldIo, menu: Parameters<typeof writeInKey>[0], words: string): Promise<void> {
  await openWriteInField(io, writeInKey(menu)!);
  await settle(500);
  if (writeInFieldText(await io.read()) !== "") throw new Error("AGENT_STDIN_NOT_READY: the write-in field did not open empty");
  await io.type(words);
  await settle(300);
  await io.key("Enter");
}
