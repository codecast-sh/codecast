// A POSIX shell line read into words, and words quoted back into a line a
// person can read or copy. Pure, so the CLI, the server and the apps parse and
// print a command the same way.

const ANSI_C_ESCAPES: Record<string, string> = { n: "\n", t: "\t", r: "\r", a: "\x07", b: "\b", e: "\x1b", E: "\x1b", f: "\f", v: "\v", "\\": "\\", "'": "'", '"': '"', "?": "?" };

/** The body of a bash `$'...'` word starting just past its opening quote: the decoded text and the index of its closing quote. bash's `printf %q` writes any value holding a newline or tab this way. `\nnn` and `\xHH` are bytes, as in bash: printf %q under the C locale, and bash 3.2 always, writes a multibyte character as its UTF-8 bytes, so the body is decoded as UTF-8 once whole. */
function ansiCQuoted(line: string, start: number): { text: string; end: number } {
  const utf8 = new TextEncoder();
  const bytes: number[] = [];
  const put = (s: string) => { for (const b of utf8.encode(s)) bytes.push(b); };
  let j = start;
  while (j < line.length && line[j] !== "'") {
    if (line[j] !== "\\") { const c = String.fromCodePoint(line.codePointAt(j)!); put(c); j += c.length; continue; }
    const e = line[j + 1] ?? "";
    const rest = line.slice(j + 1);
    let m: RegExpMatchArray | null;
    if (e in ANSI_C_ESCAPES) { put(ANSI_C_ESCAPES[e]); j += 2; }
    else if ((m = rest.match(/^[0-7]{1,3}/))) { bytes.push(parseInt(m[0], 8) & 0xff); j += 1 + m[0].length; }
    else if ((m = rest.match(/^x([0-9a-fA-F]{1,2})/))) { bytes.push(parseInt(m[1], 16)); j += 1 + m[0].length; }
    else if ((m = rest.match(/^u([0-9a-fA-F]{1,4})|^U([0-9a-fA-F]{1,8})/))) {
      const cp = parseInt(m[1] ?? m[2], 16);
      put(cp <= 0x10ffff ? String.fromCodePoint(cp) : "\\" + m[0]);
      j += 1 + m[0].length;
    }
    else if (e === "c" && j + 2 < line.length && line[j + 2] !== "'") {
      // `\c\\` is one escape: the backslash pair is the control character's letter.
      const pair = line[j + 2] === "\\" && line[j + 3] === "\\";
      put(String.fromCharCode(line.charCodeAt(j + 2) & 0x1f)); j += pair ? 4 : 3;
    }
    else { put("\\" + e); j += 2; }
  }
  // bash ends the value at a NUL byte, and an argv holding one could not be spawned.
  const nul = bytes.indexOf(0);
  return { text: new TextDecoder().decode(new Uint8Array(nul < 0 ? bytes : bytes.slice(0, nul))), end: j };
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
