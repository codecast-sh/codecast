// One slide drawn in full: its background, then the shapes of its master and layout, then its own, each placed
// by its position and size in the slide's coordinates. A slide is a picture of paper: it keeps the deck's own
// colors in both of the app's themes, because they were chosen together. Text is always a React text child,
// a link is an `a` the reader already vetted, and a picture is an object URL made by the page.
import { memo, type ReactNode } from "react";
import { useT } from "../../hooks/useI18n";
import { ErrorBoundary } from "../ErrorBoundary";
import type { Cell, Para, Placeholder, Row, Shape, Slide } from "./model";
import { usePacedRows } from "./usePacedRows";
import { boxStyle, cellStyle, cq, diagonalStyle, fillStyle, lineStyle, paraStyle, pt, runStyle, type Draw } from "./slideStyle";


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
  const className = ["dk-p", Tag === "span" ? "dk-block" : "", FACE[p.f]].filter(Boolean).join(" ");
  if (p.bu) {
    const hang = Math.max(0, -(p.ind ?? 0));
    return (
      <Tag className={`${className} dk-bullet`} style={{ ...style, display: "flex", textIndent: 0 }}>
        <span className="dk-mark" aria-hidden style={{ width: cq(hang, d.cx), marginLeft: cq(-hang, d.cx), color: p.bu.c, fontSize: p.bu.sz ? pt(p.bu.sz, d.cx) : undefined }}>{p.bu.t}</span>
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
  const style = { justifyContent: ANCHOR[text.anchor], padding: `${cq(t, d.cx)} ${cq(r, d.cx)} ${cq(b, d.cx)} ${cq(l, d.cx)}` };
  const Wrap = text.head ? "h3" : "div";
  return (
    <Wrap className={`dk-text${text.nowrap ? " dk-nowrap" : ""}`} style={style}>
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
  return <div className="dk-ph" role="img" aria-label={s.alt ? `${t(MARK[s.what])}: ${s.alt}` : t(MARK[s.what])}><span>{t(MARK[s.what])}</span></div>;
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

function Table({ s, d }: { s: Extract<Shape, { k: "tbl" }>; d: Draw }) {
  const total = s.cols.reduce((a, b) => a + b, 0);
  const pieces = usePacedRows(s.rows);
  return (
    <table className="dk-tbl" style={{ width: cq(total, d.cx) }}>
      <colgroup>{s.cols.map((w, i) => <col key={i} style={{ width: cq(w, d.cx) }} />)}</colgroup>
      <tbody>{pieces.map((rows, i) => <RowsPiece key={i} rows={rows} d={d} />)}</tbody>
    </table>
  );
}

const ShapeView = memo(function ShapeView({ s, d }: { s: Shape; d: Draw }) {
  if (s.k === "sp" && s.geom === "line") return <div className="dk-sh dk-line" style={diagonalStyle(s, s.ln, d.cx)} />;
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
  return <div className="dk-sh" style={style}>{s.k === "tbl" ? <Table s={s} d={d} /> : <Mark s={s} />}</div>;
});

/** The shapes of a slide, its master's and layout's under its own. */
export const SlideBody = memo(function SlideBody({ slide, layers, d }: { slide: Slide; layers: Shape[][]; d: Draw }) {
  return (
    <ErrorBoundary name="DeckSlide" level="inline" silent fallback={() => <div className="dk-broken" />}>
      {slide.layers.map((l) => layers[l].map((s, i) => <ShapeView key={`${l}.${i}`} s={s} d={d} />))}
      {slide.shapes.map((s, i) => <ShapeView key={i} s={s} d={d} />)}
    </ErrorBoundary>
  );
});
