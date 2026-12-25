/**
 * Quoted material (a transcript, a title, a pinned line) as a prompt carries
 * it: between tags the instructions name, so the model can tell the record
 * from the request. The material can quote the closing tag itself, in any
 * case; it is broken there so the record cannot end early.
 */
export function fenceRecord(tag: string, text: string): string {
  return `<${tag}>\n${escapeRecord(tag, text)}\n</${tag}>`;
}

export function escapeRecord(tag: string, text: string): string {
  return text.replace(new RegExp(`</${tag}`, "gi"), (m) => `<\\/${m.slice(2)}`);
}
