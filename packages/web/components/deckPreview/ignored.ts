// The elements the reader steps over on purpose, because they carry nothing a person reading the deck would miss: how a slide plays (its
// transitions and animations), the properties of a shape that the reader takes from elsewhere, lists of extensions, and the like. The list
// is the other half of the rule that no element goes missing without a word: an element the reader reaches and neither reads nor lists
// here sets the notice that something is left out. Names are as the file spells them, which is how the scanner reports them.
export const IGNORED_ELEMENTS: readonly string[] = [
  // How a slide plays, not what it holds: every word and picture is shown as the slide ends up.
  "p:transition",
  "p:timing",
  "p:bldLst",
  // Properties and links that give a shape its look or its place, read where they matter or not needed to read the text.
  "p:nvGrpSpPr",
  "p:grpSpPr",
  "p:style",
  "p:custDataLst",
  "p:clrMapOvr",
  "p:clrMap",
  "p:hf",
  "p:sldLayoutIdLst",
  "p:sldMasterIdLst",
  "p:sldIdLst",
  "p:extLst",
  "a:extLst",
  "a:pPr",
  "a:rPr",
  "a:endParaRPr",
  "a:hlinkClick",
  "a:hlinkHover",
  "a:tcPr",
  // Names and tags a shape carries about itself.
  "p:cNvPr",
  "p:cNvSpPr",
  "p:cNvPicPr",
  "p:cNvGraphicFramePr",
  "p:cNvGrpSpPr",
  "p:cNvCxnSpPr",
];

const ignored = new Set(IGNORED_ELEMENTS);
export const isIgnored = (name: string): boolean => ignored.has(name);
