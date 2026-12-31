import { linesBefore } from "./transcriptLookBack.js";

/** What the last turn that starts before `offset` runs with. */
export async function readCodexTurnBeforeOffset(filePath: string, offset: number, maxLineBytes = Infinity): Promise<{ model?: string; cwd?: string } | undefined> {
  let turn: { model?: string; cwd?: string } | undefined;
  await linesBefore(filePath, offset, (line) => {
    if (!line.includes('"turn_context"')) return false;
    let entry;
    try { entry = JSON.parse(line); } catch { return false; }
    if (entry.type !== "turn_context") return false;
    const said = (value: unknown) => typeof value === "string" ? value : undefined;
    turn = { model: said(entry.payload?.model), cwd: said(entry.payload?.cwd) };
    return true;
  }, maxLineBytes);
  return turn;
}

export const readCodexModelBeforeOffset = async (...asked: Parameters<typeof readCodexTurnBeforeOffset>): Promise<string | undefined> =>
  (await readCodexTurnBeforeOffset(...asked))?.model;
