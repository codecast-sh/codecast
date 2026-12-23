// A document's blocks as React elements. Text is always a React text child:
// nothing from the file is ever markup, a link is an `a` the reader already
// vetted, and an image is an object URL made here from the bytes and released
// when it leaves the page. The drawing is done a piece at a time, so a long
// document never holds the page for one long task.
import { createContext, memo, useContext, useMemo, useState, type CSSProperties, type ReactNode } from "react";
import { useT } from "../../hooks/useI18n";
import { useWatchEffect } from "../../hooks/useWatchEffect";
import { solVar, tint } from "../sheets/cellPaint";
import { FILL_PCT, useReadsOnFill, type ReadsOn } from "../sheetPreview/readableInk";
import { chunkEnds, groupBlocks, type Group, type ListGroup } from "./layout";
import type { Block, DocImage, Inline, Para, Placeholder } from "./model";

/** Units of drawing one piece may hold (see layout.weightOf): about a page or two of ordinary text. */
const PIECE = 400;

type Look = { images: DocImage[]; readsOn: ReadsOn };
const LookContext = createContext<Look | null>(null);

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

/** An image drawn from its bytes: the object URL lives as long as the image is on the page. */
function Picture({ at, alt, w, h }: { at: number; alt: string; w?: number; h?: number }) {
  const look = useContext(LookContext)!;
  const image = look.images[at];
  const [src, setSrc] = useState<string | null>(null);
  useWatchEffect(() => {
    if (!image) return;
    const url = URL.createObjectURL(new Blob([image.bytes as BlobPart], { type: image.type }));
    setSrc(url);
    return () => URL.revokeObjectURL(url);
  }, [image]);
  if (!image) return null;
  const width = w ?? image.w;
  const height = h ?? image.h;
  // The size the document gave it, never wider than the card; the ratio is the image's own, so the page does not jump when it loads.
  return <img className="dp-img" src={src ?? undefined} alt={alt} width={width} height={height} style={{ aspectRatio: `${image.w} / ${image.h}`, maxWidth: "100%", height: "auto" }} loading="lazy" decoding="async" />;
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

function Runs({ runs }: { runs: Inline[] }) {
  const t = useT();
  return (
    <>
      {runs.map((run, i) => {
        switch (run.k) {
          case "t": return <Text key={i} run={run} />;
          case "img": return <Picture key={i} at={run.at} alt={run.alt} w={run.w} h={run.h} />;
          case "ph": return <PlaceholderText key={i} what={run.what} alt={run.alt} />;
          case "fn": return <sup key={i} className="dp-fn" title={t("Note {n}", { n: String(run.n) })}>{run.n}</sup>;
        }
      })}
    </>
  );
}

const HEADINGS = ["h1", "h1", "h2", "h3", "h4", "h5", "h6"] as const;

function paraStyle(p: Para): CSSProperties | undefined {
  if (!p.align && !p.ind) return undefined;
  return {
    ...(p.align ? { textAlign: p.align } : {}),
    ...(p.ind?.l ? { marginInlineStart: p.ind.l } : {}),
    ...(p.ind?.r ? { marginInlineEnd: p.ind.r } : {}),
    ...(p.ind?.f ? { textIndent: p.ind.f } : {}),
  };
}

function Paragraph({ p }: { p: Para }) {
  const Tag = p.h ? HEADINGS[p.h] : "p";
  return (
    <Tag className={p.h ? "dp-h" : "dp-p"} dir={p.rtl ? "rtl" : "auto"} style={paraStyle(p)}>
      <Runs runs={p.runs} />
    </Tag>
  );
}

function ListView({ list }: { list: ListGroup }) {
  const Tag = list.ordered ? "ol" : "ul";
  return (
    // `list-style: none` takes the list role away in some screen readers, so it is given back.
    <Tag className="dp-list" role="list">
      {list.items.map((item, i) => (
        <li key={i} className="dp-item">
          {/* A bullet is decoration; a number is read. */}
          <span className="dp-marker" aria-hidden={list.ordered ? undefined : true}>{item.para.list?.label}</span>
          <div className="dp-item-body">
            <p className="dp-p" dir={item.para.rtl ? "rtl" : "auto"} style={paraStyle(item.para)}>
              <Runs runs={item.para.runs} />
            </p>
            {item.sub.map((s, j) => <ListView key={j} list={s} />)}
          </div>
        </li>
      ))}
    </Tag>
  );
}

function Table({ rows }: { rows: Extract<Block, { k: "table" }>["rows"] }) {
  const t = useT();
  return (
    // The frame takes the keyboard, so a wide table can be scrolled without a mouse.
    <div className="dp-table" role="region" tabIndex={0} aria-label={t("Table")}>
      <table>
        <tbody>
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

/** Blocks drawn at once (a cell, a text box, a note: always small, or bounded by the reader's caps). */
function Blocks({ blocks }: { blocks: Block[] }) {
  const groups = useMemo(() => groupBlocks(blocks), [blocks]);
  return <>{groups.map((g, i) => <GroupView key={i} group={g} />)}</>;
}

/** The notes at the end of a document, numbered as the text marks them. */
function Notes({ notes }: { notes: Array<{ n: number; blocks: Block[] }> }) {
  const t = useT();
  return (
    <section className="dp-notes" aria-label={t("Notes")}>
      <ol role="list">
        {notes.map((note) => (
          <li key={note.n}>
            <span className="dp-marker">{note.n}</span>
            <div className="dp-item-body"><Blocks blocks={note.blocks} /></div>
          </li>
        ))}
      </ol>
    </section>
  );
}

/** A whole document, drawn piece by piece: the first at once, the rest one piece per turn of the event loop, and its notes after the last. */
export function DocBody({ blocks, notes, images }: { blocks: Block[]; notes: Array<{ n: number; blocks: Block[] }>; images: DocImage[] }) {
  const readsOn = useReadsOnFill();
  const look = useMemo(() => ({ images, readsOn }), [images, readsOn]);
  const groups = useMemo(() => groupBlocks(blocks), [blocks]);
  const ends = useMemo(() => chunkEnds(groups, PIECE), [groups]);
  const [pieces, setPieces] = useState(1);
  useWatchEffect(() => {
    if (pieces >= ends.length) return;
    const timer = setTimeout(() => setPieces((n) => n + 1), 0);
    return () => clearTimeout(timer);
  }, [pieces, ends]);
  const drawn = ends[Math.min(pieces, ends.length) - 1] ?? 0;
  return (
    <LookContext.Provider value={look}>
      {groups.slice(0, drawn).map((g, i) => <GroupView key={i} group={g} />)}
      {pieces >= ends.length && notes.length > 0 && <Notes notes={notes} />}
    </LookContext.Provider>
  );
}
