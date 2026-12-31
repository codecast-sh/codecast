// What the reader leaves out on purpose. A document is read by what it holds, and anything in it that the reader has no name for
// is announced (a placeholder, or the page's note that something is left out). This is the one list of what is not: elements that
// carry nothing a person reading the page would miss, whatever container they sit in. A element not here and not read is an element
// the reader knows nothing of, and `Ctx.unknown` says so.
//
//   properties: how a paragraph, run, table, row, cell, section or content control looks (the looks the reader uses are read from
//     them where it matters; the rest is page layout, which the page does not follow);
//   marks: bookmarks, proofing marks, permissions and the ranges that comments and tracked changes open and close (the text
//     inside is read, the mark carries none);
//   the marks of a note or a comment inside its own part (the number is the page's own), and the separators between notes;
//   what a tracked change deleted (`w:del`, `w:moveFrom`, `w:delText`, `w:delInstrText`): Word shows the document without it;
//   page furniture inside the text: the place a page last broke, a soft hyphen, a page number, the table grid;
//   hidden text (`w:vanish`) is not an element: it is a property that hides a run, and is left out for the same reason.
// What is announced instead: headers, footers and comments by name (their parts), shapes, and everything else by `other`.
export const IGNORED_ELEMENTS = [
  "w:pPr", "w:rPr", "w:tblPr", "w:tblPrEx", "w:trPr", "w:tcPr", "w:sectPr", "w:sdtPr", "w:sdtEndPr", "w:smartTagPr", "w:customXmlPr", "w:tblGrid",
  "w:bookmarkStart", "w:bookmarkEnd", "w:proofErr", "w:permStart", "w:permEnd",
  "w:commentRangeStart", "w:commentRangeEnd", "w:commentReference", "w:annotationRef",
  "w:moveFromRangeStart", "w:moveFromRangeEnd", "w:moveToRangeStart", "w:moveToRangeEnd",
  "w:customXmlInsRangeStart", "w:customXmlInsRangeEnd", "w:customXmlDelRangeStart", "w:customXmlDelRangeEnd",
  "w:customXmlMoveFromRangeStart", "w:customXmlMoveFromRangeEnd", "w:customXmlMoveToRangeStart", "w:customXmlMoveToRangeEnd",
  "w:footnoteRef", "w:endnoteRef", "w:separator", "w:continuationSeparator",
  "w:del", "w:moveFrom", "w:delText", "w:delInstrText",
  "w:lastRenderedPageBreak", "w:softHyphen", "w:pgNum", "w:cellMerge", "w:fldData",
] as const;
const IGNORED = new Set<string>(IGNORED_ELEMENTS);

/** Whether an element is one the reader leaves out on purpose. */
export const isIgnored = (name: string): boolean => IGNORED.has(name);
