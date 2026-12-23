// A document's blocks as React elements. Text is always a React text child:
// nothing from the file is ever markup, a link is an `a` the reader already
// vetted, and an image is an object URL made here, once for each image, from the
// bytes and released when the page goes. The drawing is done a piece at a time: a
// document is cut into pieces of about a page or two, and so are the rows of a
// long table, the items of a long list, the blocks of a cell or a text box and
// the notes, each piece one turn of the event loop and paced by frame (pace.ts).
// What is drawn whole is one paragraph, bounded by DOC_PREVIEW_MAX_PARA_ITEMS
// items, DOC_PREVIEW_MAX_PARA_CHARS characters and DOC_PREVIEW_MAX_PARA_LINES
// line breaks, and the first piece of each cell of a row (at most DOC_PREVIEW_MAX_COLS).
import { createContext, memo, useContext, useId, useMemo, useRef, useState, type CSSProperties, type MouseEvent, type ReactNode } from "react";
import { useT } from "../../hooks/useI18n";
import { useWatchEffect } from "../../hooks/useWatchEffect";
import { solVar, tint } from "../sheets/cellPaint";
import { FILL_PCT, useReadsOnFill, type ReadsOn } from "../sheetPreview/readableInk";
import { groupBlocks, groupWeight, itemWeight, paraStyle, piecesOf, rowWeight, splitEnds, weightOf, type Group, type ListGroup, type ListItem } from "./layout";
import type { Block, DocImage, Inline, Para, Placeholder } from "./model";
import { createOverflowWatch, type OverflowWatch } from "./overflowWatch";
import { paced } from "./pace";

/** Units of drawing one piece may hold (see layout.weightOf): about a page or two of ordinary text. */
const PIECE = 400;

/** What every part of a page shares: the images and the object URL of each, the ink rule, the table watcher, and the prefix of the ids a note mark and its note link by. */
type Look = { images: DocImage[]; urls: string[]; readsOn: ReadsOn; overflow: OverflowWatch; base: string };
const LookContext = createContext<Look | null>(null);
/** How many tables the one being drawn sits inside. */
const TableLevel = createContext(0);

/**
 * The pieces a long run of rows, items or blocks is drawn in: the first at once, the rest one at a time, each after the frame
 * before it has been laid out (see pace.ts). `weights` is what each piece costs to draw.
 */
function useProgress(weights: number[]): number {
  const [pieces, setPieces] = useState(1);
  useWatchEffect(() => {
    if (pieces >= weights.length) return;
    return paced(weights[pieces], () => setPieces((n) => n + 1));
  }, [pieces, weights]);
  return Math.min(pieces, weights.length);
}

/** `items` cut into pieces of about `PIECE` units, and those drawn so far, with whether they are all drawn. */
function usePieces<T>(items: readonly T[], weight: (item: T) => number): { shown: T[][]; done: boolean } {
  const plan = useMemo(() => {
    const pieces = piecesOf(items, splitEnds(items, weight, PIECE));
    return { pieces, weights: pieces.map((piece) => piece.reduce((n, item) => n + weight(item), 0)) };
  }, [items, weight]);
  const shown = useProgress(plan.weights);
  return { shown: plan.pieces.slice(0, shown), done: shown >= plan.pieces.length };
}

const PLACEHOLDER_TEXT: Record<Placeholder, string> = {
  chart: "Chart",
  equation: "Equation",
  object: "Embedded object",
  diagram: "Diagram",
  svg: "SVG image",
  emf: "EMF image",
  wmf: "WMF image",
  image: "Image",
  tooLarge: "Image too large to show",
  linked: "Linked image",
  nested: "Content nested too deeply to show",
};

function PlaceholderText({ what, alt, block }: { what: Placeholder; alt?: string; block?: boolean }) {
  const t = useT();
  const label = t(PLACEHOLDER_TEXT[what]);
  const Tag = block ? "div" : "span";
  return <Tag className="dp-ph">{alt ? `${label}: ${alt}` : label}</Tag>;
}

/** An image drawn from its object URL: one for each image, however many places the document uses it in. */
function Picture({ at, alt, w, h }: { at: number; alt: string; w?: number; h?: number }) {
  const { images, urls } = useContext(LookContext)!;
  const image = images[at];
  if (!image) return null;
  const width = w ?? image.w;
  const height = h ?? image.h;
  // The size the document gave it, never wider than the card; the ratio is the image's own, so the page does not jump when it loads.
  return <img className="dp-img" src={urls[at]} alt={alt} width={width} height={height} style={{ aspectRatio: `${image.w} / ${image.h}`, maxWidth: "100%", height: "auto" }} loading="lazy" decoding="async" />;
}

function Text({ run }: { run: Inline & { k: "t" } }) {
  const { readsOn } = useContext(LookContext)!;
  const classes = [run.b && "dp-b", run.i && "dp-i", run.u && "dp-u", run.s && "dp-s"].filter(Boolean).join(" ") || undefined;
  const style: CSSProperties = {};
  // A text color that does not read on its fill is left to the page's own ink.
  if (run.c && (!run.f || readsOn(run.c, run.f))) style.color = solVar(run.c);
  if (run.f) style.backgroundColor = tint(run.f, FILL_PCT);
  const css = style.color || style.backgroundColor ? style : undefined;
  let node: ReactNode = run.rt ? <ruby>{run.text}<rt>{run.rt}</rt></ruby> : run.text;
  if (run.href) {
    // An address the reader already vetted (http, https, mailto only).
    node = (
      <a href={run.href} target="_blank" rel="noopener noreferrer nofollow" className={classes} style={css}>
        {node}
      </a>
    );
    return <>{node}</>;
  }
  if (run.v === "sup") return <sup className={classes} style={css}>{node}</sup>;
  if (run.v === "sub") return <sub className={classes} style={css}>{node}</sub>;
  return classes || css ? <span className={classes} style={css}>{node}</span> : <>{node}</>;
}

/** Takes a press on a note mark, or on a note's number, to the other end: the page's address is not touched, so the app's router never hears of it. */
function jump(id: string) {
  return (e: MouseEvent<HTMLElement>) => {
    e.preventDefault();
    const target = e.currentTarget.ownerDocument.getElementById(id);
    target?.scrollIntoView?.({ block: "nearest" });
    target?.focus({ preventScroll: true });
  };
}

function NoteMark({ n, first }: { n: number; first?: boolean }) {
  const t = useT();
  const { base } = useContext(LookContext)!;
  const note = `${base}-note-${n}`;
  return (
    // The id is on the link, which takes focus (a `sup` does not), so that the note's way back lands somewhere a keyboard can be.
    <sup className="dp-fn">
      <a id={first ? `${base}-ref-${n}` : undefined} href={`#${note}`} onClick={jump(note)} title={t("Note {n}", { n: String(n) })}>{n}</a>
    </sup>
  );
}

function Runs({ runs }: { runs: Inline[] }) {
  return (
    <>
      {runs.map((run, i) => {
        switch (run.k) {
          case "t": return <Text key={i} run={run} />;
          case "img": return <Picture key={i} at={run.at} alt={run.alt} w={run.w} h={run.h} />;
          case "ph": return <PlaceholderText key={i} what={run.what} alt={run.alt} />;
          case "fn": return <NoteMark key={i} n={run.n} first={run.first} />;
        }
      })}
    </>
  );
}

const HEADINGS = ["h1", "h1", "h2", "h3", "h4", "h5", "h6"] as const;

function Paragraph({ p }: { p: Para }) {
  const Tag = p.h ? HEADINGS[p.h] : "p";
  return (
    <Tag className={p.h ? "dp-h" : "dp-p"} dir={p.rtl ? "rtl" : "auto"} style={paraStyle(p)}>
      <Runs runs={p.runs} />
    </Tag>
  );
}

const ItemsPiece = memo(function ItemsPiece({ items }: { items: ListItem[] }) {
  return (
    <>
      {items.map((item, i) => (
        <li key={i} className="dp-item">
          {/* A bullet is decoration; a number is read. */}
          <span className="dp-marker" aria-hidden={item.para.list?.ordered ? undefined : true}>{item.para.list?.label}</span>
          <div className="dp-item-body">
            <p className="dp-p" dir={item.para.rtl ? "rtl" : "auto"} style={paraStyle(item.para)}>
              <Runs runs={item.para.runs} />
            </p>
            {item.sub.map((s, j) => <ListView key={j} list={s} />)}
          </div>
        </li>
      ))}
    </>
  );
});

function ListView({ list }: { list: ListGroup }) {
  const Tag = list.ordered ? "ol" : "ul";
  const { shown } = usePieces(list.items, itemWeight);
  return (
    // `list-style: none` takes the list role away in some screen readers, so it is given back.
    <Tag className="dp-list" role="list">
      {shown.map((items, i) => <ItemsPiece key={i} items={items} />)}
    </Tag>
  );
}

type Row = Extract<Block, { k: "table" }>["rows"][number];

const RowsPiece = memo(function RowsPiece({ rows }: { rows: Row[] }) {
  return (
    <>
      {rows.map((row, r) => (
        <tr key={r}>
          {row.cells.map((cell, c) => {
            const Cell = row.head ? "th" : "td";
            return (
              <Cell
                key={c}
                {...(row.head ? { scope: "col" as const } : {})}
                colSpan={cell.span}
                rowSpan={cell.rowSpan}
                style={cell.fill ? { backgroundColor: tint(cell.fill, FILL_PCT) } : undefined}
              >
                <Blocks blocks={cell.blocks} />
              </Cell>
            );
          })}
        </tr>
      ))}
    </>
  );
});

function Table({ rows }: { rows: Row[] }) {
  const t = useT();
  const level = useContext(TableLevel);
  const { overflow } = useContext(LookContext)!;
  const frame = useRef<HTMLDivElement>(null);
  const [scrolls, setScrolls] = useState(false);
  // Only an outer table that is wider than its frame is a stop for the keyboard: a nested one lives in a cell, and one that fits has nothing to scroll.
  useWatchEffect(() => {
    if (level > 0 || !frame.current) return;
    return overflow.watch(frame.current, setScrolls);
  }, [level, overflow]);
  const { shown } = usePieces(rows, rowWeight);
  return (
    <div ref={frame} className="dp-table" {...(scrolls ? { role: "region", tabIndex: 0, "aria-label": t("Table") } : {})}>
      <table>
        <tbody>
          <TableLevel.Provider value={level + 1}>
            {shown.map((piece, i) => <RowsPiece key={i} rows={piece} />)}
          </TableLevel.Provider>
        </tbody>
      </table>
    </div>
  );
}

function BlockView({ block }: { block: Block }) {
  const t = useT();
  switch (block.k) {
    case "p": return <Paragraph p={block} />;
    case "table": return <Table rows={block.rows} />;
    case "pb": return <hr className="dp-pb" aria-label={t("Page break")} />;
    case "box": return <aside className="dp-box" aria-label={t("Text box")}><Blocks blocks={block.blocks} /></aside>;
    case "ph": return <PlaceholderText what={block.what} block />;
  }
}

const GroupView = memo(function GroupView({ group }: { group: Group }) {
  return group.k === "list" ? <ListView list={group.list} /> : <BlockView block={group.block} />;
});

/**
 * Blocks drawn a piece at a time (a cell, a text box, a note, and the document itself): a cell that holds a whole document's
 * blocks is no longer one task. What is drawn whole is one paragraph, which the reader caps.
 */
function Blocks({ blocks }: { blocks: Block[] }) {
  const groups = useMemo(() => groupBlocks(blocks), [blocks]);
  const { shown } = usePieces(groups, groupWeight);
  return <>{shown.map((piece, i) => <Piece key={i} groups={piece} />)}</>;
}

/** One note: a finished note is drawn once, however many arrive after it. */
const NoteItem = memo(function NoteItem({ note }: { note: { n: number; blocks: Block[] } }) {
  const t = useT();
  const { base } = useContext(LookContext)!;
  return (
    <li id={`${base}-note-${note.n}`} tabIndex={-1}>
      <span className="dp-marker">
        <a href={`#${base}-ref-${note.n}`} onClick={jump(`${base}-ref-${note.n}`)} aria-label={t("Back to note {n} in the text", { n: String(note.n) })}>{note.n}</a>
      </span>
      <div className="dp-item-body"><Blocks blocks={note.blocks} /></div>
    </li>
  );
});

const noteWeight = (note: { n: number; blocks: Block[] }) => 1 + note.blocks.reduce((n, b) => n + weightOf(b), 0);

/** The notes at the end of a document, numbered as the text marks them, drawn a piece of notes at a time; each number takes the reader back to the first mark. */
function Notes({ notes }: { notes: Array<{ n: number; blocks: Block[] }> }) {
  const t = useT();
  const { shown } = usePieces(notes, noteWeight);
  const visible = shown.flat();
  return (
    <section className="dp-notes" aria-label={t("Notes")}>
      <ol role="list">
        {visible.map((note) => <NoteItem key={note.n} note={note} />)}
      </ol>
    </section>
  );
}

/** A finished piece of the document: it is drawn once, and the pieces after it cost it nothing. */
const Piece = memo(function Piece({ groups }: { groups: Group[] }) {
  return <>{groups.map((g, i) => <GroupView key={i} group={g} />)}</>;
});

/** A whole document, drawn piece by piece: the first at once, the rest one piece per turn of the event loop, and its notes after the last. */
export function DocBody({ blocks, notes, images }: { blocks: Block[]; notes: Array<{ n: number; blocks: Block[] }>; images: DocImage[] }) {
  const readsOn = useReadsOnFill();
  const base = useId();
  const overflow = useMemo(createOverflowWatch, []);
  const [urls, setUrls] = useState<string[]>([]);
  // One object URL for each image, made here and released here, however many places the document draws it in.
  useWatchEffect(() => {
    const made = images.map((image) => URL.createObjectURL(new Blob([image.bytes as BlobPart], { type: image.type })));
    setUrls(made);
    return () => made.forEach((url) => URL.revokeObjectURL(url));
  }, [images]);
  useWatchEffect(() => () => overflow.disconnect(), [overflow]);
  const look = useMemo(() => ({ images, urls, readsOn, overflow, base }), [images, urls, readsOn, overflow, base]);
  const groups = useMemo(() => groupBlocks(blocks), [blocks]);
  const { shown, done } = usePieces(groups, groupWeight);
  return (
    <LookContext.Provider value={look}>
      {shown.map((piece, i) => <Piece key={i} groups={piece} />)}
      {done && notes.length > 0 && <Notes notes={notes} />}
    </LookContext.Provider>
  );
}
