// A paste this long is a file's worth of text (a log, a dump, a whole source
// file), not something typed: ~5k tokens and up. In a composer that takes
// files it becomes a .txt attachment, so the agent gets a path instead of the
// body and the box never holds a block that size (ct-111479: a 418k-character
// paste froze the page and went out as one ~100k-token message).
export const LARGE_PASTE_CHARS = 20_000;

/** The pasted text when the clipboard carries only text at or past the limit. */
export function largePastedText(data: Pick<DataTransfer, "getData" | "types"> | null | undefined): string | null {
  if (!data || Array.from(data.types ?? []).includes("Files")) return null;
  const text = data.getData("text/plain");
  return text.length >= LARGE_PASTE_CHARS ? text : null;
}

let pasteCount = 0;
/** The text as a file the composer attaches like a dropped .txt. */
export function pastedTextFile(text: string): File {
  pasteCount += 1;
  return new File([text], pasteCount === 1 ? "pasted-text.txt" : `pasted-text-${pasteCount}.txt`, { type: "text/plain" });
}

/** "418k chars", "104k tokens": a size a person reads at a glance. */
export function charCount(n: number, unit = "chars"): string {
  return n >= 1000 ? `${Math.round(n / 1000).toLocaleString()}k ${unit}` : `${n} ${unit}`;
}

/** A file chip's size: "408 KB", "1.2 MB". */
export function fileSize(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${Math.round(bytes / 1024)} KB`;
  return `${(bytes / 1024 / 1024).toFixed(1)} MB`;
}
