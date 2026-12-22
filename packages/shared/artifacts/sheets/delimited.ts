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
  // A tab in the first line means TSV, else commas or semicolons (Excel's European export). A separator
  // inside quotes is part of a value, not a column break.
  let tabs = 0, commas = 0, semis = 0, quoted = false;
  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    if (ch === '"') quoted = !quoted;
    else if (!quoted) {
      if (ch === "\n" || ch === "\r") break;
      if (ch === "\t") tabs++;
      else if (ch === ",") commas++;
      else if (ch === ";") semis++;
    }
  }
  return { sep: tabs ? "\t" : semis > commas ? ";" : ",", start: 0 };
}

/** CSV or TSV by what the first line holds: a tab means TSV, else commas (or semicolons), or the separator a `sep=` line names. */
export function parseTable(text: string): string[][] {
  const { sep, start } = detectSeparator(text);
  return parseDelimited(start ? text.slice(start) : text, sep);
}

/** What a capped read counted of the whole text, so a caller can say how much it did not keep. */
export type DelimitedCap = { rows: number; cols: number; stats?: { rows: number; cols: number } };

/**
 * Rows of fields split on a delimiter; a field may be quoted ("a, b", "say ""hi""", line breaks inside).
 * With a cap, only that many rows and columns are kept while the whole text is still read, and
 * `cap.stats` is set to the rows (up to the last one with anything in it) and columns the text has.
 */
export function parseDelimited(text: string, sep: string, cap?: DelimitedCap): string[][] {
  const rows: string[][] = [];
  let row: string[] = [];
  let field = "";
  let i = 0;
  const src = text.replace(/\r\n?/g, "\n").replace(/\n$/, "");
  let atFieldStart = true;
  // What a capped read counts while it keeps only the part that fits.
  let rowCount = 0, lastFilled = 0, maxCols = 0, fields = 0, filled = false;
  const pushField = () => {
    fields++;
    if (field !== "") filled = true;
    if (!cap || row.length < cap.cols) row.push(field);
  };
  const endRow = () => {
    rowCount++;
    if (filled) lastFilled = rowCount;
    if (fields > maxCols) maxCols = fields;
    fields = 0;
    filled = false;
    if (!cap || rows.length < cap.rows) rows.push(row);
    row = [];
  };
  while (i < src.length) {
    const ch = src[i];
    if (atFieldStart && ch === '"') {
      // Quoted field: runs to the closing quote not followed by another.
      let j = i + 1;
      let val = "";
      let closed = false;
      while (j < src.length) {
        if (src[j] === '"') {
          if (src[j + 1] === '"') {
            val += '"';
            j += 2;
            continue;
          }
          closed = true;
          j++;
          break;
        }
        val += src[j++];
      }
      if (closed && (j >= src.length || src[j] === sep || src[j] === "\n")) {
        field = val;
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
      field += ch;
      atFieldStart = false;
    }
    i++;
  }
  pushField();
  endRow();
  if (cap) cap.stats = { rows: lastFilled, cols: maxCols };
  return rows;
}

/** Values as TSV for the clipboard; fields with tabs, newlines or quotes are quoted. */
export function toTsv(grid: string[][]): string {
  return grid.map((r) => r.map((v) => (/[\t\n"]/.test(v) ? `"${v.replace(/"/g, '""')}"` : v)).join("\t")).join("\n");
}
