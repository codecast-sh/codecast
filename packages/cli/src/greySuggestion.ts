const SGR = /\x1b\[([0-9;]*)m/g;

// A middle grey: Claude's "inactive" colour in every theme. Its typed text is
// the default foreground, or black or white, neither of which matches.
function isMiddleGrey(sgr: string): boolean {
  if (sgr === "90") return true;
  const indexed = /^38;5;(\d+)$/.exec(sgr);
  if (indexed) return +indexed[1] >= 236 && +indexed[1] <= 251;
  const rgb = /^38;2;(\d+);(\d+);(\d+)$/.exec(sgr);
  return !!rgb && rgb[1] === rgb[2] && rgb[2] === rgb[3] && +rgb[1] >= 48 && +rgb[1] <= 208;
}

// Claude Code 2.1.358 draws its prompt suggestion in grey where earlier
// versions used faint text. Read as typed, "yes, add the 100 GB" passed for a
// queued "yes" already at the prompt: delivery pressed Enter on an empty box
// for six hours and held every later message (jx7055sb, 2026-12-29). Takes a
// capture made with -e and blanks a suggestion: text that turns grey right
// after the ❯ under the composer's top rule, up to the next colour or the
// bottom rule. A pasted chip stands for real input and is kept.
export function dropGreySuggestion(pane: string): string {
  const rows = pane.split("\n");
  const plain = rows.map((row) => row.replace(SGR, ""));
  const isRule = (row: string | undefined) => /^[─━]{3}/.test(row ?? "");
  let caret = rows.length - 1;
  while (caret > 0 && !(plain[caret].startsWith("❯") && isRule(plain[caret - 1]))) caret--;
  if (caret <= 0) return pane;
  const start = /^((?:\x1b\[[0-9;]*m)*❯(?:\x1b\[[0-9;]*m)*\s*(?:\x1b\[39m)?)\x1b\[([0-9;]*)m/.exec(rows[caret]);
  if (!start || !isMiddleGrey(start[2]) || /^❯\s*\[(?:Pasted|Image)/.test(plain[caret])) return pane;
  const from = start[0].length;
  for (let i = caret; i < rows.length && !isRule(plain[i]); i++) {
    const offset = i === caret ? from : 0;
    SGR.lastIndex = offset;
    const end = SGR.exec(rows[i]);
    rows[i] = rows[i].slice(0, offset) + (end ? rows[i].slice(end.index) : "");
    if (end) break;
  }
  return rows.join("\n");
}
