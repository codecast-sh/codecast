// Test fixtures: a zip written by hand, so a test can make the files a real
// writer never would (a part that inflates past what its directory claims, a
// directory of thousands of parts, an encrypted flag).
export type FixturePart = {
  body: string | Uint8Array;
  /** Stored (0) or deflated (8). */
  method?: 0 | 8;
  /** What the directory says the part inflates to, when a test wants it to lie. */
  claimedSize?: number;
  /** General-purpose flag bits; bit 0 marks an encrypted part. */
  flags?: number;
};

export function zipOf(parts: Record<string, string | Uint8Array | FixturePart>): Uint8Array {
  const enc = new TextEncoder();
  const locals: Uint8Array[] = [];
  const central: Uint8Array[] = [];
  let offset = 0;
  const entries = Object.entries(parts);
  for (const [name, spec] of entries) {
    const part: FixturePart = typeof spec === "string" || spec instanceof Uint8Array ? { body: spec } : spec;
    const nameB = enc.encode(name);
    const raw = typeof part.body === "string" ? enc.encode(part.body) : part.body;
    const method = part.method ?? 8;
    const data = method === 0 ? raw : Bun.deflateSync(raw);
    const full = part.claimedSize ?? raw.length;
    const lh = new DataView(new ArrayBuffer(30));
    lh.setUint32(0, 0x04034b50, true);
    lh.setUint16(8, method, true);
    lh.setUint32(18, data.length, true);
    lh.setUint32(22, full, true);
    lh.setUint16(26, nameB.length, true);
    locals.push(new Uint8Array(lh.buffer), nameB, data);
    const ch = new DataView(new ArrayBuffer(46));
    ch.setUint32(0, 0x02014b50, true);
    ch.setUint16(8, part.flags ?? 0, true);
    ch.setUint16(10, method, true);
    ch.setUint32(20, data.length, true);
    ch.setUint32(24, full, true);
    ch.setUint16(28, nameB.length, true);
    ch.setUint32(42, offset, true);
    central.push(new Uint8Array(ch.buffer), nameB);
    offset += 30 + nameB.length + data.length;
  }
  const cdSize = central.reduce((n, b) => n + b.length, 0);
  const end = new DataView(new ArrayBuffer(22));
  end.setUint32(0, 0x06054b50, true);
  end.setUint16(8, entries.length, true);
  end.setUint16(10, entries.length, true);
  end.setUint32(12, cdSize, true);
  end.setUint32(16, offset, true);
  const all = [...locals, ...central, new Uint8Array(end.buffer)];
  const out = new Uint8Array(all.reduce((n, b) => n + b.length, 0));
  let p = 0;
  for (const b of all) {
    out.set(b, p);
    p += b.length;
  }
  return out;
}

const NS = 'xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships"';

export type FixtureSheet = { name: string; xml: string; hidden?: boolean; rels?: string };

/** A workbook: sheets by name, with the parts every reader needs around them. */
export function workbookOf(sheets: FixtureSheet[], extra: { sharedStrings?: string[]; styles?: string; workbookPr?: string; parts?: Record<string, string | Uint8Array | FixturePart> } = {}): Uint8Array {
  const parts: Record<string, string | FixturePart> = {
    "xl/workbook.xml": `<workbook ${NS}>${extra.workbookPr ?? ""}<sheets>${sheets.map((s, i) => `<sheet name="${s.name}" sheetId="${i + 1}"${s.hidden ? ' state="hidden"' : ""} r:id="rId${i + 1}"/>`).join("")}</sheets></workbook>`,
    "xl/_rels/workbook.xml.rels": `<Relationships>${sheets.map((_, i) => `<Relationship Id="rId${i + 1}" Target="worksheets/sheet${i + 1}.xml"/>`).join("")}</Relationships>`,
  };
  if (extra.sharedStrings) parts["xl/sharedStrings.xml"] = `<sst ${NS}>${extra.sharedStrings.map((s) => `<si><t>${s}</t></si>`).join("")}</sst>`;
  if (extra.styles) parts["xl/styles.xml"] = extra.styles;
  sheets.forEach((s, i) => {
    parts[`xl/worksheets/sheet${i + 1}.xml`] = `<worksheet ${NS}>${s.xml}</worksheet>`;
    if (s.rels) parts[`xl/worksheets/_rels/sheet${i + 1}.xml.rels`] = `<Relationships>${s.rels}</Relationships>`;
  });
  return zipOf({ ...parts, ...extra.parts });
}
