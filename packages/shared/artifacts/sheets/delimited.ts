// Delimited text in and out of a sheet: a clipboard paste, a CSV import, a copy.

/** Parse TSV the way Sheets and Excel put it on the clipboard: quoted fields may hold tabs, newlines and "". */
export function parseTsv(text: string): string[][] {
  return parseDelimited(text, "\t");
}

/** The separator a delimited text uses, and where its data starts. */
export function detectSeparator(text: string): { sep: string; start: number } {
  // Excel's own marker: a first line "sep=;" names the separator and is not data.
  const marker = text.match(/^sep=(.)\r?\n/i);
  if (marker) return { sep: marker[1], start: marker[0].length };
  // A tab in the first record means TSV, else commas or semicolons (Excel's European export). A separator
  // inside a quoted field is part of a value, not a column break, and a quote opens a field only where it
  // starts one (a stray 24" mid-field is just a character), as parseDelimited reads it. Only the start of the
  // text is read, so a quote that never closes cannot make this read the whole file.
  let tabs = 0, commas = 0, semis = 0, quoted = false, atStart = true;
  for (let i = 0, end = Math.min(text.length, 65_536); i < end; i++) {
    const ch = text[i];
    if (quoted) {
      if (ch !== '"') continue;
      if (text[i + 1] === '"') i++;
      else quoted = false;
      continue;
    }
    if (ch === "\n" || ch === "\r") break;
    if (ch === '"' && atStart) quoted = true;
    atStart = ch === "\t" || ch === "," || ch === ";";
    if (ch === "\t") tabs++;
    else if (ch === ",") commas++;
    else if (ch === ";") semis++;
  }
  return { sep: tabs ? "\t" : semis > commas ? ";" : ",", start: 0 };
}

/** CSV or TSV by what the first line holds: a tab means TSV, else commas (or semicolons), or the separator a `sep=` line names. */
export function parseTable(text: string): string[][] {
  const { sep, start } = detectSeparator(text);
  return parseDelimited(start ? text.slice(start) : text, sep);
}

/** What a capped read counted of the whole text, so a caller can say how much it did not keep. `steps` is the read's own work: its turns round the loop, which follow the fields and quoted runs and never the characters. */
export type DelimitedCap = { rows: number; cols: number; stats?: { rows: number; cols: number }; steps?: number };

/**
 * Rows of fields split on a delimiter; a field may be quoted ("a, b", "say ""hi""", line breaks inside).
 * With a cap, only that many rows and columns are kept while the whole text is still read, and
 * `cap.stats` is set to the rows and columns the text has, each up to the last one with anything in it (empty fields on the end of a line are not columns).
 * A field is cut out of the text whole: one made a character at a time keeps a string object for every character.
 */
export function parseDelimited(text: string, sep: string, cap?: DelimitedCap): string[][] {
  const rows: string[][] = [];
  let row: string[] = [];
  let field = "";
  let i = 0;
  // A line break is \n, \r\n or \r. Text with no \r is read as it is.
  const unified = text.includes("\r") ? text.replace(/\r\n?/g, "\n") : text;
  const src = unified.endsWith("\n") ? unified.slice(0, -1) : unified;
  let atFieldStart = true;
  let steps = 0;
  // What a capped read counts while it keeps only the part that fits.
  let rowCount = 0, lastFilled = 0, maxCols = 0, fields = 0, lastCol = 0, filled = false;
  const pushField = () => {
    fields++;
    if (field !== "") {
      filled = true;
      lastCol = fields;
    }
    if (!cap || row.length < cap.cols) row.push(field);
  };
  const endRow = () => {
    rowCount++;
    if (filled) lastFilled = rowCount;
    if (lastCol > maxCols) maxCols = lastCol;
    fields = 0;
    lastCol = 0;
    filled = false;
    if (!cap || rows.length < cap.rows) rows.push(row);
    row = [];
  };
  while (i < src.length) {
    steps++;
    const ch = src[i];
    if (atFieldStart && ch === '"') {
      // Quoted field: runs to the closing quote not followed by another. Its text is cut out between the quotes, a doubled one kept as one.
      let j = i + 1;
      let from = j;
      const pieces: string[] = [];
      let closed = false;
      for (;;) {
        steps++;
        const q = src.indexOf('"', j);
        if (q < 0) break;
        if (src[q + 1] === '"') {
          pieces.push(src.slice(from, q + 1));
          j = from = q + 2;
          continue;
        }
        pieces.push(src.slice(from, q));
        j = q + 1;
        closed = true;
        break;
      }
      if (closed && (j >= src.length || src[j] === sep || src[j] === "\n")) {
        field = pieces.length === 1 ? pieces[0] : pieces.join("");
        i = j;
        atFieldStart = false;
        continue;
      }
      // Not a well-formed quoted field: read it literally.
    }
    if (ch === sep) {
      pushField();
      field = "";
      atFieldStart = true;
    } else if (ch === "\n") {
      pushField();
      endRow();
      field = "";
      atFieldStart = true;
    } else {
      // The rest of the field, up to the next separator or line break, cut out in one piece.
      let end = i + 1;
      while (end < src.length && src[end] !== sep && src[end] !== "\n") end++;
      field = src.slice(i, end);
      atFieldStart = false;
      i = end;
      continue;
    }
    i++;
  }
  pushField();
  endRow();
  if (cap) {
    cap.stats = { rows: lastFilled, cols: maxCols };
    cap.steps = steps;
  }
  return rows;
}

/** Values as TSV for the clipboard; fields with tabs, newlines or quotes are quoted. */
export function toTsv(grid: string[][]): string {
  return grid.map((r) => r.map((v) => (/[\t\n"]/.test(v) ? `"${v.replace(/"/g, '""')}"` : v)).join("\t")).join("\n");
}
