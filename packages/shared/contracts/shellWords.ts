// A POSIX shell line read into words, and words quoted back into a line a
// person can read or copy. Pure, so the CLI, the server and the apps parse and
// print a command the same way.

const ANSI_C_ESCAPES: Record<string, string> = { n: "\n", t: "\t", r: "\r", a: "\x07", b: "\b", e: "\x1b", E: "\x1b", f: "\f", v: "\v", "\\": "\\", "'": "'", '"': '"', "?": "?" };

/** The body of a bash `$'...'` word starting just past its opening quote: the decoded text and the index of its closing quote. bash's `printf %q` writes any value holding a newline or tab this way. */
function ansiCQuoted(line: string, start: number): { text: string; end: number } {
  let text = "";
  let j = start;
  while (j < line.length && line[j] !== "'") {
    if (line[j] !== "\\") { text += line[j++]; continue; }
    const e = line[j + 1] ?? "";
    let m: RegExpMatchArray | null;
    if (e in ANSI_C_ESCAPES) { text += ANSI_C_ESCAPES[e]; j += 2; }
    else if ((m = line.slice(j + 1).match(/^[0-7]{1,3}/))) { text += String.fromCharCode(parseInt(m[0], 8)); j += 1 + m[0].length; }
    else if ((m = line.slice(j + 1).match(/^x([0-9a-fA-F]{1,2})/))) { text += String.fromCharCode(parseInt(m[1], 16)); j += 1 + m[0].length; }
    else if ((m = line.slice(j + 1).match(/^u([0-9a-fA-F]{1,4})|^U([0-9a-fA-F]{1,8})/))) { text += String.fromCodePoint(parseInt(m[1] ?? m[2], 16)); j += 1 + m[0].length; }
    else { text += "\\" + e; j += 2; }
  }
  return { text, end: j };
}

/** A shell line's words, quotes resolved ('...', "..." with its escapes, bash's $'...' and $"...", and their concatenations). `|`, `;` and `&` come back as words of their own. */
export function shellWords(line: string): string[] {
  const out: string[] = [];
  let cur: string | null = null;
  for (let i = 0; i < line.length; i++) {
    let ch = line[i];
    if (ch === "$" && line[i + 1] === "'") { const { text, end } = ansiCQuoted(line, i + 2); cur = (cur ?? "") + text; i = end; continue; }
    if (ch === "$" && line[i + 1] === '"') { i++; ch = '"'; }
    if (ch === "'") { const end = line.indexOf("'", i + 1); cur = (cur ?? "") + line.slice(i + 1, end < 0 ? line.length : end); i = end < 0 ? line.length : end; continue; }
    if (ch === '"') {
      let j = i + 1; let v = "";
      while (j < line.length && line[j] !== '"') { if (line[j] === "\\" && /["\\$`\n]/.test(line[j + 1] ?? "")) { v += line[j + 1]; j += 2; } else v += line[j++]; }
      cur = (cur ?? "") + v; i = j; continue;
    }
    if (ch === "\\") { cur = (cur ?? "") + (line[i + 1] ?? ""); i++; continue; }
    if (/\s/.test(ch) || ch === "|" || ch === ";" || ch === "&") { if (cur !== null) out.push(cur); cur = null; if (ch !== " " && ch !== "\t" && ch !== "\n") out.push(ch); continue; }
    cur = (cur ?? "") + ch;
  }
  if (cur !== null) out.push(cur);
  return out;
}

/** Always single-quoted: safe inside eval, $(…) and a `bash -c` body. */
export function shellQuote(value: string): string {
  return `'${value.replace(/'/g, `'\\''`)}'`;
}

/** Bare when it is a plain word, else shellQuote: the readable form of a command line. */
export function shellArg(value: string): string {
  if (value === "") return "''";
  return /^[A-Za-z0-9_./:=+@,%-]+$/.test(value) ? value : shellQuote(value);
}
