import { linesBefore } from "./transcriptLookBack.js";

export async function readCodexModelBeforeOffset(filePath: string, offset: number, maxLineBytes = Infinity): Promise<string | undefined> {
  let model: string | undefined;
  await linesBefore(filePath, offset, (line) => {
    if (!line.includes('"turn_context"')) return false;
    let entry;
    try { entry = JSON.parse(line); } catch { return false; }
    if (entry.type !== "turn_context") return false;
    if (typeof entry.payload?.model === "string") model = entry.payload.model;
    return true;
  }, maxLineBytes);
  return model;
}
