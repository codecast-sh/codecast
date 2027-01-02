// One slide drawn in full: its background, then the shapes of its master and layout, then its own, each placed
// by its position and size in the slide's coordinates, a piece at a time as the pacer lets them through. A slide is a picture of paper: it keeps the deck's own
// colors in both of the app's themes, because they were chosen together. Text is always a React text child,
// a link is an `a` the reader already vetted, and a picture is an object URL made by the page.
import { memo, useMemo, useState, type CSSProperties, type ReactNode } from "react";
import { useWatchEffect } from "../../hooks/useWatchEffect";
import { useT } from "../../hooks/useI18n";
import { ErrorBoundary } from "../ErrorBoundary";
import type { Cell, Para, Placeholder, Row, Shape, Slide } from "./model";
import { paced } from "../filePreview/pace";
import { planOf, progressOf } from "./slidePieces";
import { boxStyle, cellStyle, cq, diagonalStyle, fillStyle, lineStyle, outlineOf, paraStyle, pt, runStyle, type Draw } from "./slideStyle";


const FACE = { sans: "", serif: "dk-serif", mono: "dk-mono" } as const;

function Paragraph({ p, d, as: Tag = "p" }: { p: Para; d: Draw; as?: "p" | "span" }) {
  const t = useT();
  const style = paraStyle(p, d.cx);
  const runs = p.runs.map((r, i) => {
    const cls = [FACE[r.f ?? p.f] || undefined].filter(Boolean).join(" ") || undefined;
    let inner: ReactNode = r.eq ? <span className="dk-eq">{t("Equation")}</span> : r.n ? d.number : r.t;
    if (r.href) inner = <a href={r.href} target="_blank" rel="noopener noreferrer nofollow">{inner}</a>;
    return <span key={i} className={cls} style={runStyle(r, d.cx)}>{inner}</span>;
  });
  // The text of this shape was cut here.
  if (p.cut) runs.push(<span key="cut" className="dk-more">{"\u2026"}</span>);
  const className = ["dk-p", Tag === "span" ? "dk-block" : "", FACE[p.f]].filter(Boolean).join(" ");
  if (p.bu) {
    // The paragraph starts where the mark does (paraStyle), and the mark is as wide as the indent: the words begin at the margin, or after a mark wider than that.
    const hang = Math.max(0, -(p.ind ?? 0));
    return (
      <Tag className={`${className} dk-bullet`} style={{ ...style, display: "flex", textIndent: 0 }}>
        <span className="dk-mark" aria-hidden style={{ minWidth: cq(hang, d.cx), color: p.bu.c, fontSize: p.bu.sz ? pt(p.bu.sz, d.cx) : undefined }}>{p.bu.t}</span>
        <span className="dk-run">{runs}</span>
      </Tag>
    );
  }
  return <Tag className={className} style={style}>{runs.length ? runs : <br />}</Tag>;
}

const ANCHOR = { t: "flex-start", c: "center", b: "flex-end" } as const;

function Text({ s, d }: { s: Extract<Shape, { k: "sp" }>; d: Draw }) {
  const text = s.text!;
  const [l, t, r, b] = text.ins;
  const style: CSSProperties = { justifyContent: ANCHOR[text.anchor], padding: `${cq(t, d.cx)} ${cq(r, d.cx)} ${cq(b, d.cx)} ${cq(l, d.cx)}` };
  // PowerPoint never mirrors text. The box is mirrored by a flip, so the text is mirrored back: a horizontal flip leaves it as it is
  // and a vertical flip turns it upside down (the box's flip and the mirror make a half turn). Both flips are a half turn of the box.
  const turns = [!!s.fh !== !!s.fv ? "scaleX(-1)" : "", text.vert === 270 ? "rotate(180deg)" : ""].filter(Boolean);
  if (turns.length) style.transform = turns.join(" ");
  // `vert` and `vert270` turn every character on its side (East Asian ones too), and the East Asian direction leaves them upright.
  if (text.vert) {
    style.writingMode = "vertical-rl";
    if (text.vert !== "ea") style.textOrientation = "sideways";
  }
  // A line leaves its words no width to wrap in when it stands straight up: they stay on one line rather than a letter to each.
  const nowrap = text.nowrap || (s.geom === "line" && s.w <= l + r);
  const Wrap = text.head ? "h3" : "div";
  return (
    <Wrap className={`dk-text${nowrap ? " dk-nowrap" : ""}`} style={style}>
      {text.paras.map((p, i) => <Paragraph key={i} p={p} d={d} as={text.head ? "span" : "p"} />)}
    </Wrap>
  );
}

const MARK: Record<Placeholder, string> = {
  chart: "Chart", diagram: "Diagram", video: "Video", audio: "Audio", equation: "Equation", object: "Embedded object", ink: "Ink drawing",
  svg: "SVG image", emf: "EMF image", wmf: "WMF image", image: "Image", tooLarge: "Image too large to show", linked: "Linked image",
};

function Mark({ s }: { s: Extract<Shape, { k: "ph" }> }) {
  const t = useT();
  // A mark is never mirrored or turned over by the flips of its box.
  const undo = [s.fh ? "scaleX(-1)" : "", s.fv ? "scaleY(-1)" : ""].filter(Boolean).join(" ");
  return <div className="dk-ph" role="img" aria-label={s.alt ? `${t(MARK[s.what])}: ${s.alt}` : t(MARK[s.what])} style={undo ? { transform: undo } : undefined}><span>{t(MARK[s.what])}</span></div>;
}

function Picture({ s, d }: { s: Extract<Shape, { k: "pic" }>; d: Draw }) {
  const url = d.urls[s.at];
  if (!url) return null;
  const [cl, ct, cr, cb] = s.crop ?? [0, 0, 0, 0];
  const w = 1 - cl - cr;
  const h = 1 - ct - cb;
  const img = s.crop ? { width: `${r4(100 / w)}%`, height: `${r4(100 / h)}%`, left: `${r4((-cl * 100) / w)}%`, top: `${r4((-ct * 100) / h)}%` } : { width: "100%", height: "100%", left: 0, top: 0 };
  return <img className="dk-img" src={url} alt={s.alt} draggable={false} decoding="async" style={img} />;
}

const r4 = (n: number) => Math.round(n * 10_000) / 10_000;

const RowsPiece = memo(function RowsPiece({ rows, d }: { rows: Row[]; d: Draw }) {
  return (
    <>
      {rows.map((row, ri) => (
        <tr key={ri} style={{ height: cq(row.h, d.cx) }}>
          {row.cells.map((c: Cell, ci) => {
            const Tag = c.head ? "th" : "td";
            return (
              <Tag key={ci} colSpan={c.span} rowSpan={c.rowSpan} scope={c.head ? "col" : undefined} style={cellStyle(c)}>
                {c.paras.map((p, i) => <Paragraph key={i} p={p} d={d} />)}
              </Tag>
            );
          })}
        </tr>
      ))}
    </>
  );
});

/** The rows of a table are drawn a piece at a time, after the shapes of the slide: `chunks` are all its pieces, `n` the ones in. */
function Table({ s, d, chunks, n }: { s: Extract<Shape, { k: "tbl" }>; d: Draw; chunks: Row[][]; n: number }) {
  const total = s.cols.reduce((a, b) => a + b, 0);
  return (
    <table className="dk-tbl" style={{ width: cq(total, d.cx) }}>
      <colgroup>{s.cols.map((w, i) => <col key={i} style={{ width: cq(w, d.cx) }} />)}</colgroup>
      <tbody>{chunks.slice(0, n).map((rows, i) => <RowsPiece key={i} rows={rows} d={d} />)}</tbody>
    </table>
  );
}

const ShapeView = memo(function ShapeView({ s, d, chunks, n }: { s: Shape; d: Draw; chunks?: Row[][]; n: number }) {
  if (s.k === "sp" && s.geom === "line") {
    const bar = <div className="dk-sh dk-line" style={diagonalStyle(s, s.ln, d.cx)} />;
    // The words on a line sit in its box, which the bar alone does not fill.
    return s.text ? <>{bar}<div className="dk-sh" style={boxStyle(s, d.cx)}><Text s={s} d={d} /></div></> : bar;
  }
  const style = boxStyle(s, d.cx);
  if (s.k === "sp") {
    Object.assign(style, fillStyle(s.fill, d.urls), lineStyle(s.ln, d.cx));
    if (s.geom === "ellipse") style.borderRadius = "50%";
    else if (s.geom === "round") style.borderRadius = cq(s.radius! * Math.min(s.w, s.h), d.cx);
    return <div className="dk-sh" style={style}>{s.text && <Text s={s} d={d} />}</div>;
  }
  if (s.k === "pic") {
    Object.assign(style, lineStyle(s.ln, d.cx));
    if (s.geom === "ellipse") style.borderRadius = "50%";
    return <div className="dk-sh dk-pic" style={style}><Picture s={s} d={d} /></div>;
  }
  return <div className="dk-sh" style={style}>{s.k === "tbl" ? <Table s={s} d={d} chunks={chunks ?? []} n={n} /> : <Mark s={s} />}</div>;
});

/**
 * The shapes of a slide, its master's and layout's under its own. A slide that is near the view keeps its outline until the
 * pacer lets its first piece through, then the shapes come in pieces of whole shapes and the rows of its tables after them.
 * The outline is what is not on the page yet, so every word is on it once, and it goes with the last piece. A slide that
 * leaves takes its pieces off the page and out of the line.
 */
const SlideShapes = memo(function SlideShapes({ slide, layers, d, near }: { slide: Slide; layers: Shape[][]; d: Draw; near: boolean }) {
  const plan = planOf(slide, layers);
  const [drawn, setDrawn] = useState(0);
  // Another slide in this place (another deck in the card) starts over: its pieces are not these, so the count of the old ones means nothing, and the first commit with it draws none.
  const [of, setOf] = useState(plan);
  const same = of === plan;
  if (!same) {
    setOf(plan);
    setDrawn(0);
  }
  if (!near && drawn) setDrawn(0);
  const shown = same ? Math.min(drawn, plan.pieces.length) : 0;
  useWatchEffect(() => {
    if (!near || shown >= plan.pieces.length) return;
    // Registered from an effect: a render that is dropped leaves nothing in line, and a slide that leaves takes its piece out.
    return paced(plan.pieces[shown].weight, () => setDrawn(shown + 1));
  }, [near, shown, plan]);
  const progress = useMemo(() => progressOf(plan, shown), [plan, shown]);
  const done = shown >= plan.pieces.length;
  const outline = useMemo(() => {
    if (done) return "";
    const own = Math.max(0, progress.shapes - plan.layers);
    const rows = (at: number) => (plan.entries[plan.layers + at].chunks ?? []).slice(0, progress.chunks.get(plan.layers + at) ?? 0).reduce((n, c) => n + c.length, 0);
    return outlineOf(slide, { shapes: own, rows }, d.number);
  }, [done, slide, plan, progress, d.number]);
  // The title is a heading on the page once its shape is.
  const titled = progress.shapes - plan.layers > 0 && slide.shapes.slice(0, progress.shapes - plan.layers).some((s) => s.k === "sp" && s.text?.head);
  return (
    <>
      {plan.entries.slice(0, progress.shapes).map((e, i) => <ShapeView key={e.key} s={e.shape} d={d} chunks={e.chunks} n={progress.chunks.get(i) ?? 0} />)}
      {!done && (
        <div className="dk-outline">
          {slide.title && !titled && <h3>{slide.title}</h3>}
          {outline && <p>{outline}</p>}
        </div>
      )}
    </>
  );
});

/** A slide the page cannot draw takes down only itself. */
export function SlideDraw(props: { slide: Slide; layers: Shape[][]; d: Draw; near: boolean }) {
  return (
    <ErrorBoundary name="DeckSlide" level="inline" silent fallback={() => <div className="dk-broken" />}>
      <SlideShapes {...props} />
    </ErrorBoundary>
  );
}
