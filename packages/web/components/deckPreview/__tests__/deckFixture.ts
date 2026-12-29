// Test fixtures: a .pptx built from XML strings, so a test can write the files a real writer never would (a
// slide of a million empty tags, a master used by a thousand slides, a hyperlink to a script). The zip writer is
// the spreadsheet tests'; the picture headers are the document tests'.
import { zipOf, type FixturePart } from "../../sheetPreview/__tests__/xlsxFixture";
import { deflateSync } from "node:zlib";

export { gifOf, jpegOf, pngOf, webpOf } from "../../docPreview/__tests__/docxFixture";

export const NS = 'xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships" xmlns:p="http://schemas.openxmlformats.org/presentationml/2006/main" xmlns:mc="http://schemas.openxmlformats.org/markup-compatibility/2006" xmlns:a14="http://schemas.microsoft.com/office/drawing/2010/main" xmlns:c="http://schemas.openxmlformats.org/drawingml/2006/chart"';
const REL = "http://schemas.openxmlformats.org/officeDocument/2006/relationships";

export const THEME = `<a:theme xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main" name="Office"><a:themeElements><a:clrScheme name="Office"><a:dk1><a:sysClr val="windowText" lastClr="000000"/></a:dk1><a:lt1><a:sysClr val="window" lastClr="FFFFFF"/></a:lt1><a:dk2><a:srgbClr val="44546A"/></a:dk2><a:lt2><a:srgbClr val="E7E6E6"/></a:lt2><a:accent1><a:srgbClr val="4472C4"/></a:accent1><a:accent2><a:srgbClr val="ED7D31"/></a:accent2><a:accent3><a:srgbClr val="A5A5A5"/></a:accent3><a:accent4><a:srgbClr val="FFC000"/></a:accent4><a:accent5><a:srgbClr val="5B9BD5"/></a:accent5><a:accent6><a:srgbClr val="70AD47"/></a:accent6><a:hlink><a:srgbClr val="0563C1"/></a:hlink><a:folHlink><a:srgbClr val="954F72"/></a:folHlink></a:clrScheme><a:fontScheme name="Office"><a:majorFont><a:latin typeface="Calibri Light"/></a:majorFont><a:minorFont><a:latin typeface="Calibri"/></a:minorFont></a:fontScheme><a:fmtScheme name="Office"><a:fillStyleLst><a:solidFill><a:schemeClr val="phClr"/></a:solidFill><a:gradFill><a:gsLst><a:gs pos="0"><a:schemeClr val="phClr"><a:lumMod val="110000"/></a:schemeClr></a:gs><a:gs pos="100000"><a:schemeClr val="phClr"><a:lumMod val="90000"/></a:schemeClr></a:gs></a:gsLst><a:lin ang="5400000"/></a:gradFill><a:solidFill><a:schemeClr val="phClr"/></a:solidFill></a:fillStyleLst><a:lnStyleLst><a:ln w="6350"><a:solidFill><a:schemeClr val="phClr"/></a:solidFill></a:ln><a:ln w="12700"><a:solidFill><a:schemeClr val="phClr"/></a:solidFill></a:ln><a:ln w="19050"><a:solidFill><a:schemeClr val="phClr"/></a:solidFill></a:ln></a:lnStyleLst><a:bgFillStyleLst><a:solidFill><a:schemeClr val="phClr"/></a:solidFill><a:solidFill><a:schemeClr val="phClr"><a:tint val="95000"/></a:schemeClr></a:solidFill></a:bgFillStyleLst></a:fmtScheme></a:themeElements></a:theme>`;

/** A master with a title and a body placeholder, text styles like Office's, and the shapes the caller adds. */
export const masterOf = (extra = "", bg = '<p:bg><p:bgRef idx="1001"><a:schemeClr val="bg1"/></p:bgRef></p:bg>', styles = "") =>
  `<p:sldMaster ${NS}><p:cSld>${bg}<p:spTree><p:nvGrpSpPr><p:cNvPr id="1" name=""/><p:cNvGrpSpPr/><p:nvPr/></p:nvGrpSpPr><p:grpSpPr/>` +
  `<p:sp><p:nvSpPr><p:cNvPr id="2" name="Title Placeholder 1"/><p:cNvSpPr><a:spLocks noGrp="1"/></p:cNvSpPr><p:nvPr><p:ph type="title"/></p:nvPr></p:nvSpPr><p:spPr><a:xfrm><a:off x="838200" y="365125"/><a:ext cx="10515600" cy="1325563"/></a:xfrm><a:prstGeom prst="rect"><a:avLst/></a:prstGeom></p:spPr><p:txBody><a:bodyPr vert="horz" lIns="91440" tIns="45720" rIns="91440" bIns="45720" anchor="ctr"><a:normAutofit/></a:bodyPr><a:lstStyle/><a:p><a:r><a:rPr lang="en-US"/><a:t>Click to edit Master title style</a:t></a:r></a:p></p:txBody></p:sp>` +
  `<p:sp><p:nvSpPr><p:cNvPr id="3" name="Text Placeholder 2"/><p:cNvSpPr><a:spLocks noGrp="1"/></p:cNvSpPr><p:nvPr><p:ph type="body" idx="1"/></p:nvPr></p:nvSpPr><p:spPr><a:xfrm><a:off x="838200" y="1825625"/><a:ext cx="10515600" cy="4351338"/></a:xfrm><a:prstGeom prst="rect"><a:avLst/></a:prstGeom></p:spPr><p:txBody><a:bodyPr vert="horz" lIns="91440" tIns="45720" rIns="91440" bIns="45720"><a:normAutofit/></a:bodyPr><a:lstStyle/><a:p><a:pPr lvl="0"/><a:r><a:rPr lang="en-US"/><a:t>Click to edit Master text styles</a:t></a:r></a:p></p:txBody></p:sp>` +
  `${extra}</p:spTree></p:cSld><p:clrMap bg1="lt1" tx1="dk1" bg2="lt2" tx2="dk2" accent1="accent1" accent2="accent2" accent3="accent3" accent4="accent4" accent5="accent5" accent6="accent6" hlink="hlink" folHlink="folHlink"/>` +
  `<p:txStyles><p:titleStyle><a:lvl1pPr algn="l" defTabSz="914400"><a:lnSpc><a:spcPct val="90000"/></a:lnSpc><a:spcBef><a:spcPct val="0"/></a:spcBef><a:buNone/><a:defRPr sz="4400" kern="1200"><a:solidFill><a:schemeClr val="tx1"/></a:solidFill><a:latin typeface="+mj-lt"/></a:defRPr></a:lvl1pPr></p:titleStyle>` +
  `<p:bodyStyle><a:lvl1pPr marL="228600" indent="-228600" algn="l"><a:lnSpc><a:spcPct val="90000"/></a:lnSpc><a:spcBef><a:spcPts val="1000"/></a:spcBef><a:buFont typeface="Arial"/><a:buChar char="&#8226;"/><a:defRPr sz="2800"><a:solidFill><a:schemeClr val="tx1"/></a:solidFill><a:latin typeface="+mn-lt"/></a:defRPr></a:lvl1pPr>` +
  `<a:lvl2pPr marL="685800" indent="-228600"><a:spcBef><a:spcPts val="500"/></a:spcBef><a:buFont typeface="Arial"/><a:buChar char="&#8226;"/><a:defRPr sz="2400"/></a:lvl2pPr><a:lvl3pPr marL="1143000" indent="-228600"><a:spcBef><a:spcPts val="500"/></a:spcBef><a:buFont typeface="Arial"/><a:buChar char="&#8226;"/><a:defRPr sz="2000"/></a:lvl3pPr>${styles}</p:bodyStyle>` +
  `<p:otherStyle><a:defPPr><a:defRPr lang="en-US"/></a:defPPr></p:otherStyle></p:txStyles></p:sldMaster>`;

export const layoutOf = (extra = "", attrs = "") =>
  `<p:sldLayout ${NS} ${attrs}><p:cSld name="Title and Content"><p:spTree><p:nvGrpSpPr><p:cNvPr id="1" name=""/><p:cNvGrpSpPr/><p:nvPr/></p:nvGrpSpPr><p:grpSpPr/>` +
  `<p:sp><p:nvSpPr><p:cNvPr id="2" name="Title 1"/><p:cNvSpPr><a:spLocks noGrp="1"/></p:cNvSpPr><p:nvPr><p:ph type="title"/></p:nvPr></p:nvSpPr><p:spPr/><p:txBody><a:bodyPr/><a:lstStyle/><a:p><a:r><a:rPr lang="en-US"/><a:t>Click to edit Master title style</a:t></a:r></a:p></p:txBody></p:sp>` +
  `<p:sp><p:nvSpPr><p:cNvPr id="3" name="Content Placeholder 2"/><p:cNvSpPr><a:spLocks noGrp="1"/></p:cNvSpPr><p:nvPr><p:ph idx="1"/></p:nvPr></p:nvSpPr><p:spPr/><p:txBody><a:bodyPr/><a:lstStyle/><a:p><a:pPr lvl="0"/><a:r><a:rPr lang="en-US"/><a:t>Click to edit Master text styles</a:t></a:r></a:p></p:txBody></p:sp>${extra}</p:spTree></p:cSld></p:sldLayout>`;

export type DeckParts = {
  /** The XML inside each slide's shape tree. */
  slides: string[];
  /** Attributes on the `p:sld` of slide `i` and a background (`p:bg`) before its tree. */
  slideAttrs?: Record<number, string>;
  bgs?: Record<number, string>;
  /** What follows `p:cSld` in slide `i` (`p:clrMapOvr`). */
  tails?: Record<number, string>;
  size?: [number, number];
  master?: string;
  layout?: string;
  theme?: string;
  /** Relationships of slide `i`: `<Relationship .../>` elements. */
  slideRels?: Record<number, string>;
  /** Notes text of slide `i`. */
  notes?: Record<number, string>;
  /** Extra parts by path (pictures under ppt/media). */
  parts?: Record<string, string | Uint8Array | FixturePart>;
  /** What to put into the presentation part after the size (default text style). */
  presentationExtra?: string;
  /** The XML of a layout of its own that slide `i` uses, rather than the shared one. */
  layoutOf?: Record<number, string>;
  /** The XML of a master of its own, which the layout of its own that slide `i` uses is under. */
  masterOf?: Record<number, string>;
};

export const slideOf = (shapes: string, attrs = "", bg = "", tail = "") =>
  `<?xml version="1.0" encoding="UTF-8" standalone="yes"?><p:sld ${NS} ${attrs}><p:cSld>${bg}<p:spTree><p:nvGrpSpPr><p:cNvPr id="1" name=""/><p:cNvGrpSpPr/><p:nvPr/></p:nvGrpSpPr><p:grpSpPr/>${shapes}</p:spTree></p:cSld>${tail}</p:sld>`;

export function deckOf(d: DeckParts): Uint8Array {
  const n = d.slides.length;
  const ids = d.slides.map((_, i) => `<p:sldId id="${256 + i}" r:id="rIdS${i}"/>`).join("");
  const presRels = d.slides.map((_, i) => `<Relationship Id="rIdS${i}" Type="${REL}/slide" Target="slides/slide${i + 1}.xml"/>`).join("") + `<Relationship Id="rIdM" Type="${REL}/slideMaster" Target="slideMasters/slideMaster1.xml"/>`;
  const [cx, cy] = d.size ?? [12_192_000, 6_858_000];
  const parts: Record<string, string | Uint8Array | FixturePart> = {
    "_rels/.rels": `<Relationships><Relationship Id="rId1" Type="${REL}/officeDocument" Target="ppt/presentation.xml"/></Relationships>`,
    "ppt/presentation.xml": `<p:presentation ${NS}><p:sldMasterIdLst><p:sldMasterId id="2147483648" r:id="rIdM"/></p:sldMasterIdLst><p:sldIdLst>${ids}</p:sldIdLst><p:sldSz cx="${cx}" cy="${cy}"/><p:notesSz cx="6858000" cy="9144000"/>${d.presentationExtra ?? ""}</p:presentation>`,
    "ppt/_rels/presentation.xml.rels": `<Relationships>${presRels}</Relationships>`,
    "ppt/slideMasters/slideMaster1.xml": d.master ?? masterOf(),
    "ppt/slideMasters/_rels/slideMaster1.xml.rels": `<Relationships><Relationship Id="rId1" Type="${REL}/slideLayout" Target="../slideLayouts/slideLayout1.xml"/><Relationship Id="rId9" Type="${REL}/theme" Target="../theme/theme1.xml"/></Relationships>`,
    "ppt/slideLayouts/slideLayout1.xml": d.layout ?? layoutOf(),
    "ppt/slideLayouts/_rels/slideLayout1.xml.rels": `<Relationships><Relationship Id="rId1" Type="${REL}/slideMaster" Target="../slideMasters/slideMaster1.xml"/></Relationships>`,
    "ppt/theme/theme1.xml": d.theme ?? THEME,
  };
  for (let i = 0; i < n; i++) {
    const notes = d.notes?.[i];
    parts[`ppt/slides/slide${i + 1}.xml`] = slideOf(d.slides[i], d.slideAttrs?.[i] ?? "", d.bgs?.[i] ?? "", d.tails?.[i] ?? "");
    const own = d.layoutOf?.[i];
    if (own !== undefined) {
      parts[`ppt/slideLayouts/slideLayout${i + 2}.xml`] = own;
      const master = d.masterOf?.[i];
      if (master !== undefined) {
        parts[`ppt/slideMasters/slideMaster${i + 2}.xml`] = master;
        parts[`ppt/slideMasters/_rels/slideMaster${i + 2}.xml.rels`] = parts["ppt/slideMasters/_rels/slideMaster1.xml.rels"];
      }
      parts[`ppt/slideLayouts/_rels/slideLayout${i + 2}.xml.rels`] = `<Relationships><Relationship Id="rId1" Type="${REL}/slideMaster" Target="../slideMasters/slideMaster${master !== undefined ? i + 2 : 1}.xml"/></Relationships>`;
    }
    parts[`ppt/slides/_rels/slide${i + 1}.xml.rels`] = `<Relationships><Relationship Id="rIdL" Type="${REL}/slideLayout" Target="../slideLayouts/slideLayout${own !== undefined ? i + 2 : 1}.xml"/>${notes !== undefined ? `<Relationship Id="rIdN" Type="${REL}/notesSlide" Target="../notesSlides/notesSlide${i + 1}.xml"/>` : ""}${d.slideRels?.[i] ?? ""}</Relationships>`;
    if (notes !== undefined) parts[`ppt/notesSlides/notesSlide${i + 1}.xml`] = `<p:notes ${NS}><p:cSld><p:spTree><p:sp><p:nvSpPr><p:cNvPr id="2" name="Slide Image"/><p:cNvSpPr/><p:nvPr><p:ph type="sldImg"/></p:nvPr></p:nvSpPr><p:spPr/></p:sp><p:sp><p:nvSpPr><p:cNvPr id="3" name="Notes"/><p:cNvSpPr/><p:nvPr><p:ph type="body" idx="1"/></p:nvPr></p:nvSpPr><p:spPr/><p:txBody><a:bodyPr/><a:lstStyle/>${notes.split("\n").map((l) => `<a:p><a:r><a:t>${l}</a:t></a:r></a:p>`).join("")}</p:txBody></p:sp></p:spTree></p:cSld></p:notes>`;
  }
  return zipOf({ ...parts, ...d.parts });
}

// ── Small builders ──────────────────────────────────────────────────────────

let nextId = 10;
/** A run of text, with run properties. */
export const run = (text: string, props = "") => `<a:r><a:rPr lang="en-US"${props.startsWith("<") ? `>${props}</a:rPr>` : `${props ? ` ${props}` : ""}/>`}<a:t>${text}</a:t></a:r>`;
/** A paragraph, with paragraph properties (attributes and children as one `<a:pPr ...>...</a:pPr>`). */
export const para = (runs: string, pPr = "") => `<a:p>${pPr}${runs}</a:p>`;
export const xfrm = (x: number, y: number, w: number, h: number, attrs = "") => `<a:xfrm${attrs ? ` ${attrs}` : ""}><a:off x="${x}" y="${y}"/><a:ext cx="${w}" cy="${h}"/></a:xfrm>`;

type SpOpts = { name?: string; ph?: string; box?: [number, number, number, number]; geom?: string; fill?: string; ln?: string; paras?: string; txBox?: boolean; body?: string; lst?: string; style?: string; attrs?: string; id?: number };
/** A shape: a placeholder (`ph` is the attributes of `p:ph`), a text box, an autoshape. */
export const sp = (o: SpOpts = {}) =>
  `<p:sp><p:nvSpPr><p:cNvPr id="${o.id ?? nextId++}" name="${o.name ?? "Shape"}"${o.attrs ? ` ${o.attrs}` : ""}/><p:cNvSpPr${o.txBox ? ' txBox="1"' : ""}/><p:nvPr>${o.ph !== undefined ? `<p:ph ${o.ph}/>` : ""}</p:nvPr></p:nvSpPr>` +
  `<p:spPr>${o.box ? xfrm(...o.box) : ""}${o.geom !== undefined ? `<a:prstGeom prst="${o.geom}"><a:avLst/></a:prstGeom>` : o.box ? '<a:prstGeom prst="rect"><a:avLst/></a:prstGeom>' : ""}${o.fill ?? ""}${o.ln ?? ""}</p:spPr>${o.style ?? ""}` +
  `${o.paras !== undefined ? `<p:txBody><a:bodyPr${o.body ? ` ${o.body}` : ""}/><a:lstStyle>${o.lst ?? ""}</a:lstStyle>${o.paras}</p:txBody>` : ""}</p:sp>`;
export const solid = (hex: string) => `<a:solidFill><a:srgbClr val="${hex}"/></a:solidFill>`;
export const scheme = (name: string, ops = "") => `<a:solidFill><a:schemeClr val="${name}">${ops}</a:schemeClr></a:solidFill>`;
export const line = (hex: string, w = 12700) => `<a:ln w="${w}">${solid(hex)}</a:ln>`;

/** A shape with a title placeholder and one line of text. */
export const title = (text: string) => sp({ name: "Title", ph: 'type="title"', paras: para(run(text)) });
export const bodyOf = (...paras: string[]) => sp({ name: "Content", ph: 'idx="1"', paras: paras.join("") });

export const pic = (rid: string, box: [number, number, number, number], alt = "", extra = "", attrs = "") =>
  `<p:pic><p:nvPicPr><p:cNvPr id="${nextId++}" name="Picture" descr="${alt}"/><p:cNvPicPr/><p:nvPr/></p:nvPicPr><p:blipFill><a:blip r:embed="${rid}"/>${extra}<a:stretch><a:fillRect/></a:stretch></p:blipFill><p:spPr${attrs}>${xfrm(...box)}<a:prstGeom prst="rect"><a:avLst/></a:prstGeom></p:spPr></p:pic>`;
export const imageRel = (id: string, target: string) => `<Relationship Id="${id}" Type="${REL}/image" Target="${target}"/>`;
export const linkRel = (id: string, target: string) => `<Relationship Id="${id}" Type="${REL}/hyperlink" Target="${target}" TargetMode="External"/>`;

export const grp = (box: [number, number, number, number], child: [number, number, number, number], inner: string, attrs = "") =>
  `<p:grpSp><p:nvGrpSpPr><p:cNvPr id="${nextId++}" name="Group"/><p:cNvGrpSpPr/><p:nvPr/></p:nvGrpSpPr><p:grpSpPr><a:xfrm${attrs ? ` ${attrs}` : ""}><a:off x="${box[0]}" y="${box[1]}"/><a:ext cx="${box[2]}" cy="${box[3]}"/><a:chOff x="${child[0]}" y="${child[1]}"/><a:chExt cx="${child[2]}" cy="${child[3]}"/></a:xfrm></p:grpSpPr>${inner}</p:grpSp>`;

export const table = (box: [number, number, number, number], cols: number[], rows: string[], tblPr = '<a:tblPr firstRow="1" bandRow="1"/>') =>
  `<p:graphicFrame><p:nvGraphicFramePr><p:cNvPr id="${nextId++}" name="Table"/><p:cNvGraphicFramePr/><p:nvPr/></p:nvGraphicFramePr><p:xfrm><a:off x="${box[0]}" y="${box[1]}"/><a:ext cx="${box[2]}" cy="${box[3]}"/></p:xfrm><a:graphic><a:graphicData uri="http://schemas.openxmlformats.org/drawingml/2006/table"><a:tbl>${tblPr}<a:tblGrid>${cols.map((w) => `<a:gridCol w="${w}"/>`).join("")}</a:tblGrid>${rows.join("")}</a:tbl></a:graphicData></a:graphic></p:graphicFrame>`;
export const tr = (cells: string[], h = 370840) => `<a:tr h="${h}">${cells.join("")}</a:tr>`;
export const tc = (text: string, attrs = "", pr = "") => `<a:tc${attrs ? ` ${attrs}` : ""}><a:txBody><a:bodyPr/><a:lstStyle/>${para(run(text))}</a:txBody><a:tcPr>${pr}</a:tcPr></a:tc>`;
export const frameOf = (uri: string, box: [number, number, number, number], inner = "") =>
  `<p:graphicFrame><p:nvGraphicFramePr><p:cNvPr id="${nextId++}" name="Frame"/><p:cNvGraphicFramePr/><p:nvPr/></p:nvGraphicFramePr><p:xfrm><a:off x="${box[0]}" y="${box[1]}"/><a:ext cx="${box[2]}" cy="${box[3]}"/></p:xfrm><a:graphic><a:graphicData uri="${uri}">${inner}</a:graphicData></a:graphic></p:graphicFrame>`;

// ── A picture that really decodes ───────────────────────────────────────────

const be32 = (n: number) => [(n >>> 24) & 255, (n >>> 16) & 255, (n >>> 8) & 255, n & 255];
const chunk = (type: string, data: Uint8Array) => {
  const body = Uint8Array.from([...type].map((c) => c.charCodeAt(0)).concat([...data]));
  return Uint8Array.from([...be32(data.length), ...body, ...be32(Bun.hash.crc32(body) >>> 0)]);
};
/** A PNG of w by h that a browser decodes: each pixel is what `color(x, y)` says (r, g, b). */
export function realPng(w: number, h: number, color: (x: number, y: number) => [number, number, number]): Uint8Array {
  const raw = new Uint8Array((w * 3 + 1) * h);
  for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) raw.set(color(x, y), y * (w * 3 + 1) + 1 + x * 3);
  const parts = [Uint8Array.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), chunk("IHDR", Uint8Array.from([...be32(w), ...be32(h), 8, 2, 0, 0, 0])), chunk("IDAT", deflateSync(raw)), chunk("IEND", new Uint8Array())];
  return Uint8Array.from(parts.flatMap((p) => [...p]));
}
