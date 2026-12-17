// How each board element draws. Every element is one absolutely placed node
// in world coordinates, in z order, memoized on its own row so a drag
// re-renders only what moved (and the connectors attached to it).
import { memo, useContext, useLayoutEffect, useRef, useState } from "react";
import { ArrowUpRight, ChevronRight } from "lucide-react";
import {
  boardArtFor,
  connectorGeometry,
  labelSpot,
  elementBox,
  frameCollapsed,
  shapeFontSize,
  shapeOutline,
  smoothPath,
  stickyLayout,
  unflatten,
  type Box,
} from "@codecast/shared/artifacts/board";
import { BOARD_ART_URLS } from "./boardArtUrls";
import { formatKey } from "./boardMarks";
import { RichText } from "./BoardRichText";
import { RichEditor } from "./BoardRichEditor";
import { EntityObjectCard } from "../EntityObjectCard";
import { PageFavicon, PublishedPageEmbed } from "../PublishedPageEmbed";
import { KeyCap } from "../KeyCap";
import { usePageInfoRow } from "../../hooks/usePageInfo";
import { useWatchEffect } from "../../hooks/useWatchEffect";
import { pageShareUrl } from "../../lib/publishedPageUrls";
import { PAGE_ESCAPE_MESSAGE } from "../../../shared/render/pageTheme";
import { colorToken, shapeFill, stickyFill, tint } from "./boardColors";
import type { BoardEl } from "./boardTypes";
import { FrameTitle, FrameTools } from "./BoardFrameParts";
import { BoardSticker } from "./BoardSticker";
import { BoardFrameContext } from "../../lib/boards/frameContext";

export type EditProps = {
  /** This element's text is being edited in place. */
  editing: boolean;
  onEditInput(text: string): void;
  onEditDone(): void;
  /** Tab while typing in a sticky: a new sticky beside it (1) or below it (-1, with Shift). */
  onEditNext?(dir: 1 | -1): void;
};

type ViewProps = { el: BoardEl } & EditProps;

/**
 * An uncontrolled textarea for in-place editing: React never rewrites its
 * text node, so a keystroke costs one preview write and nothing else.
 */
function InlineEditor({ value, className, style, onInput, onDone, onNext, selectAll, singleLine }: {
  value: string;
  className: string;
  style?: React.CSSProperties;
  onInput(text: string): void;
  onDone(): void;
  onNext?(dir: 1 | -1): void;
  selectAll?: boolean;
  /** A title or label: Enter commits it rather than starting a new line. */
  singleLine?: boolean;
}) {
  const ref = useRef<HTMLTextAreaElement | null>(null);
  useLayoutEffect(() => {
    const t = ref.current;
    if (!t) return;
    t.focus({ preventScroll: true });
    if (selectAll) t.select();
    else t.setSelectionRange(t.value.length, t.value.length);
    // Mount-only: focus once when editing starts.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);
  return (
    <textarea
      ref={ref}
      defaultValue={value}
      className={`board-edit ${className}`}
      style={style}
      spellCheck={false}
      onInput={(e) => onInput(e.currentTarget.value)}
      onBlur={onDone}
      onPointerDown={(e) => e.stopPropagation()}
      onKeyDown={(e) => {
        e.stopPropagation();
        const t = e.currentTarget;
        const f = formatKey(e, t.value, t.selectionStart, t.selectionEnd);
        if (f) {
          e.preventDefault();
          t.value = f.value;
          t.setSelectionRange(f.start, f.end);
          onInput(f.value);
          return;
        }
        if (e.key === "Tab" && onNext) {
          e.preventDefault();
          onNext(e.shiftKey ? -1 : 1);
          return;
        }
        if (e.key === "Escape" || (e.key === "Enter" && (e.metaKey || e.ctrlKey || (singleLine && !e.shiftKey)))) {
          e.preventDefault();
          onDone();
        }
      }}
    />
  );
}

function boxStyle(el: BoardEl, extra?: React.CSSProperties): React.CSSProperties {
  const b = elementBox(el);
  const rot = typeof el.rot === "number" && el.rot ? `rotate(${el.rot}deg)` : undefined;
  return { left: b.x, top: b.y, width: b.w, height: b.h, transform: rot, ...extra };
}

const StickyView = memo(function StickyView({ el, editing, onEditInput, onEditDone, onEditNext }: ViewProps) {
  const b = elementBox(el);
  const icon = typeof el.icon === "string" ? el.icon : "";
  const art = boardArtFor(icon);
  const text = typeof el.text === "string" ? el.text : "";
  const [draft, setDraft] = useState(text);
  const shown = editing ? draft : text;
  const { iconH, size } = stickyLayout(shown, b.w, b.h, icon, !!art);
  // A sticky holding a list reads left-aligned, as FigJam's do; centred lines beside left-hung bullets look ragged.
  const list = /^(- |• )/m.test(shown) || undefined;
  return (
    <div data-key={el.key} className="board-el board-sticky" style={boxStyle(el, { background: stickyFill(el.color) })}>
      {art ? (
        <img className="board-sticky-icon" src={BOARD_ART_URLS[art]} alt="" draggable={false} style={{ height: iconH, width: iconH, objectFit: "contain" }} />
      ) : icon ? (
        <div className="board-sticky-icon" style={{ fontSize: iconH * 0.82, height: iconH }} aria-hidden>{icon}</div>
      ) : null}
      {editing ? (
        <RichEditor
          value={text}
          className="board-sticky-text"
          data-list={list}
          style={{ fontSize: size }}
          onInput={(t) => { setDraft(t); onEditInput(t); }}
          onDone={onEditDone}
          onNext={onEditNext}
        />
      ) : (
        // A long first line is not a title: the far-zoom view leaves it at its size rather than enlarging and cropping it.
        <div className="board-sticky-text" data-list={list} data-long={shown.split("\n")[0].length > 28 || undefined} style={{ fontSize: size, ["--fs" as any]: `${size}px` }}>
          <RichText text={shown} titleFirst />
        </div>
      )}
    </div>
  );
});

const TextView = memo(function TextView({ el, editing, onEditInput, onEditDone }: ViewProps) {
  const size = typeof el.size === "number" ? el.size : 20;
  const style: React.CSSProperties = {
    fontSize: size,
    fontWeight: el.weight === "bold" ? 650 : 400,
    color: el.color ? colorToken(el.color) : "var(--sol-text)",
    textAlign: el.align === "center" ? "center" : el.align === "right" ? "right" : "left",
    lineHeight: 1.3,
  };
  const text = typeof el.text === "string" ? el.text : "";
  // Text with no width set is as wide as its longest line in whatever face the theme uses; the box estimate is only a floor.
  const auto = typeof el.w !== "number" ? { width: "max-content", minWidth: elementBox(el).w, whiteSpace: "pre" as const } : {};
  return (
    <div data-key={el.key} className="board-el board-text" style={boxStyle(el, { ...style, ...auto })}>
      {editing ? <RichEditor value={text} className="board-text-edit" style={style} onInput={onEditInput} onDone={onEditDone} /> : text ? <RichText text={text} /> : <span className="board-placeholder">Text</span>}
    </div>
  );
});

/** A shape's illustration (or emoji) before its words. */
function ShapeIcon({ icon, size }: { icon: unknown; size: number }) {
  if (typeof icon !== "string" || !icon) return null;
  const art = boardArtFor(icon);
  if (art) return <img src={BOARD_ART_URLS[art]} alt="" draggable={false} style={{ height: size, width: size, objectFit: "contain", flex: "none" }} />;
  return <span aria-hidden>{icon} </span>;
}

const ShapeView = memo(function ShapeView({ el, editing, onEditInput, onEditDone }: ViewProps) {
  const b = elementBox(el);
  const shape = typeof el.shape === "string" ? el.shape : "rect";
  const outline = shapeOutline(shape, b.w, b.h);
  const color = colorToken(el.color, "blue");
  const solid = el.solid === true;
  const fill = solid ? color : shapeFill(el.color);
  const stroke = solid ? "transparent" : color;
  const text = typeof el.text === "string" ? el.text : "";
  const fontSize = shapeFontSize(shape, b.h);
  const textStyle: React.CSSProperties = { fontSize, color: solid ? "var(--board-on-solid)" : "var(--sol-text)", fontWeight: shape === "pill" ? 650 : 500 };
  return (
    <div data-key={el.key} className="board-el board-shape" style={boxStyle(el)}>
      {outline ? (
        <svg className="board-shape-svg" width={b.w} height={b.h} viewBox={`0 0 ${b.w} ${b.h}`} aria-hidden>
          <path d={outline} fill={fill} stroke={stroke} strokeWidth={1.5} strokeLinejoin="round" />
        </svg>
      ) : (
        <div className="board-shape-box" style={{ background: fill, border: `1.5px solid ${stroke}`, borderRadius: shape === "pill" ? b.h / 2 : 6 }} />
      )}
      {editing ? (
        <RichEditor value={text} className="board-shape-text" style={textStyle} onInput={onEditInput} onDone={onEditDone} />
      ) : (
        text && <div className="board-shape-text" style={{ ...textStyle, gap: "0.4em" }}><ShapeIcon icon={el.icon} size={fontSize * 1.6} /><div><RichText text={text} /></div></div>
      )}
    </div>
  );
});

type FrameProps = {
  /** A frame the pointer is over: its controls show. */
  hovered?: boolean;
  /** A selected frame shows its controls too: a tap selects, and a touch screen has no hover. */
  selected?: boolean;
  /** A folded frame's "(n)", counted from the live board by its drawer (boardFolds' foldCount), so a held element added or deleted redraws the pill. */
  held?: number;
};

const FrameView = memo(function FrameView({ el, editing, onEditInput, onEditDone, hovered, selected, held }: ViewProps & FrameProps) {
  const title = typeof el.title === "string" ? el.title : "";
  const folded = frameCollapsed(el);
  const actions = useContext(BoardFrameContext);
  const color = el.color ? colorToken(el.color) : "var(--sol-text-muted)";
  const label = editing ? <InlineEditor value={title} className="board-frame-title-edit" onInput={onEditInput} onDone={onEditDone} selectAll singleLine /> : <FrameTitle el={el} title={title} />;
  if (folded) {
    // A folded frame is a pill, pressed and dragged as a whole (no data-frame: its body is not canvas).
    return (
      <div data-key={el.key} data-folded className="board-el board-frame board-frame-pill" style={boxStyle(el, { background: tint(el.color ?? "gray", 10), borderColor: tint(el.color ?? "gray", 34), color })}>
        {actions.readOnly ? (
          <span className="board-frame-pill-chev" aria-hidden><ChevronRight size={16} strokeWidth={1.75} /></span>
        ) : (
          <button type="button" data-board-ui className="board-frame-pill-chev" aria-label="Expand frame" title="Expand" onClick={() => actions.toggleFold(el.key)}>
            <ChevronRight size={16} strokeWidth={1.75} />
          </button>
        )}
        <span className="board-frame-pill-title">{label}</span>
        <span className="board-frame-pill-count">({held ?? 0})</span>
      </div>
    );
  }
  return (
    <div data-key={el.key} data-frame className={`board-el board-frame${hovered ? " is-hovered" : ""}${selected ? " is-selected" : ""}`} style={boxStyle(el, { background: tint(el.color ?? "gray", 7), borderColor: tint(el.color ?? "gray", 34) })}>
      <div className="board-frame-title" data-part="frame-title" style={{ color }}>{label}</div>
      {!editing && <FrameTools el={el} />}
    </div>
  );
});

const PenView = memo(function PenView({ el }: { el: BoardEl }) {
  const pts = unflatten(el.points);
  const width = typeof el.width === "number" ? el.width : 4;
  const d = smoothPath(pts);
  const x = typeof el.x === "number" ? el.x : 0, y = typeof el.y === "number" ? el.y : 0;
  return (
    <svg data-key={el.key} className="board-el board-svg" style={{ left: x, top: y }} width={1} height={1} aria-hidden>
      <path d={d} className="board-hit" strokeWidth={Math.max(width, 14)} />
      <path d={d} fill="none" stroke={colorToken(el.color, "gray")} strokeOpacity={typeof el.opacity === "number" ? el.opacity : 1} strokeWidth={width} strokeLinecap="round" strokeLinejoin="round" />
    </svg>
  );
});

function arrowHead(tip: { x: number; y: number }, angle: number, size: number): string {
  const a1 = angle + Math.PI - 0.45, a2 = angle + Math.PI + 0.45;
  return `${tip.x},${tip.y} ${tip.x + Math.cos(a1) * size},${tip.y + Math.sin(a1) * size} ${tip.x + Math.cos(a2) * size},${tip.y + Math.sin(a2) * size}`;
}

export const ConnectorView = memo(function ConnectorView({ el, from, to, obstacles, editing, onEditInput, onEditDone }: ViewProps & { from?: BoardEl; to?: BoardEl; obstacles?: readonly Box[] }) {
  const g = connectorGeometry(el, (k) => (k === el.from ? from : k === el.to ? to : undefined), el.curve === "elbow" ? obstacles : undefined);
  if (!g) return null;
  const color = colorToken(el.color, "gray");
  const width = typeof el.width === "number" ? el.width : 2;
  const arrow = typeof el.arrow === "string" ? el.arrow : "end";
  const head = 9 + width * 1.5;
  const label = typeof el.label === "string" ? el.label : "";
  // While typing, the label stays where the line's middle is; drawn, it steps beside a leg too short to show past it.
  const spot = editing ? g.mid : labelSpot(g, label);
  return (
    <div data-key={el.key} className="board-el board-connector" style={{ left: 0, top: 0 }}>
      <svg className="board-svg" width={1} height={1} aria-hidden>
        <path d={g.d} className="board-hit" strokeWidth={16} />
        <path d={g.d} fill="none" stroke={color} strokeWidth={width} strokeLinecap="round" strokeDasharray={el.dash ? `${width * 3} ${width * 3}` : undefined} />
        {(arrow === "end" || arrow === "both") && <polygon points={arrowHead(g.b, g.angleEnd, head)} fill={color} />}
        {arrow === "both" && <polygon points={arrowHead(g.a, g.angleStart, head)} fill={color} />}
      </svg>
      {(label || editing) && (
        <div className="board-connector-label" style={{ left: spot.x, top: spot.y }}>
          {editing ? <InlineEditor value={label} className="board-connector-label-edit" onInput={onEditInput} onDone={onEditDone} singleLine /> : label}
        </div>
      )}
    </div>
  );
});

const ImageView = memo(function ImageView({ el }: { el: BoardEl }) {
  const src = typeof el.src === "string" ? el.src : "";
  return (
    <div data-key={el.key} className="board-el board-image" style={boxStyle(el)}>
      {src ? <img src={src} alt={typeof el.alt === "string" ? el.alt : ""} draggable={false} /> : <div className="board-image-pending" />}
    </div>
  );
});

const StampView = memo(function StampView({ el }: { el: BoardEl }) {
  const b = elementBox(el);
  if (typeof el.who === "string") {
    return (
      <div data-key={el.key} className="board-el board-stamp board-sticker" style={boxStyle(el)}>
        <BoardSticker el={el} />
      </div>
    );
  }
  const art = boardArtFor(el.emoji);
  return (
    <div data-key={el.key} className="board-el board-stamp" style={boxStyle(el, { fontSize: b.w * 0.78 })}>
      {art ? <img src={BOARD_ART_URLS[art]} alt={art} draggable={false} style={{ width: "100%", height: "100%", objectFit: "contain" }} /> : typeof el.emoji === "string" ? el.emoji : "👍"}
    </div>
  );
});

/** A live codecast object: the same card a conversation draws for its reference, in its current state. */
const CardView = memo(function CardView({ el, interactive }: { el: BoardEl; interactive?: boolean }) {
  const ref = typeof el.ref === "string" ? el.ref : "";
  return (
    <div data-key={el.key} className={`board-el board-card${interactive ? " is-interactive" : ""}`} style={boxStyle(el)}>
      <div className="board-card-inner">{ref ? <EntityObjectCard refId={ref} count={1} /> : null}</div>
    </div>
  );
});

/** Which page on the board is entered (taking the pointer), and how to change it: given by an editable board, which
 *  enters on a double-click or the selection bar. Without it the page keeps its own state (the shared view). */
export type PageLiveProps = { pageLive?: boolean; onPageLive?(key: string | null): void };

/**
 * A published page, live: its header (title, caption, open in a new tab) over the page itself. The page takes no
 * pointer until it is entered, so the board pans, selects, drags and resizes it like any element; entered, people
 * scroll and click inside it, and Escape (in the page or on the board) or a press outside leaves.
 */
const PageView = memo(function PageView({ el, pageLive, onPageLive }: { el: BoardEl } & PageLiveProps) {
  const slug = typeof el.slug === "string" ? el.slug : "";
  const caption = typeof el.caption === "string" ? el.caption : "";
  const info = usePageInfoRow(slug);
  const title = (info && !info.missing && !info.locked && info.title) || "Published page";
  const controlled = !!onPageLive;
  const [own, setOwn] = useState(false);
  const live = controlled ? !!pageLive : own;
  const setLive = (on: boolean) => (onPageLive ? onPageLive(on ? el.key : null) : setOwn(on));
  const setLiveRef = useRef(setLive);
  setLiveRef.current = setLive;
  const ref = useRef<HTMLDivElement | null>(null);
  useWatchEffect(() => {
    if (!live) return;
    const node = ref.current;
    node?.querySelector("iframe")?.focus();
    const leave = () => setLiveRef.current(false);
    const onMessage = (e: MessageEvent) => {
      if ((e.data as { type?: unknown } | null)?.type !== PAGE_ESCAPE_MESSAGE || !e.source || e.source !== node?.querySelector("iframe")?.contentWindow) return;
      leave();
      (node.closest("[data-board]") as HTMLElement | null)?.focus({ preventScroll: true });
    };
    // The selection bar drives the entered page (its Done toggles it), so a press there is the bar's to act on.
    const onPress = (e: PointerEvent) => {
      const target = e.target as Element | null;
      if (!node?.contains(target) && !target?.closest?.(".board-bar")) leave();
    };
    // An editable board backs out of the page on its own Escape, a layer before the selection.
    const onKey = (e: KeyboardEvent) => { if (e.key === "Escape") leave(); };
    window.addEventListener("message", onMessage);
    window.addEventListener("pointerdown", onPress, true);
    if (!controlled) window.addEventListener("keydown", onKey, true);
    return () => {
      window.removeEventListener("message", onMessage);
      window.removeEventListener("pointerdown", onPress, true);
      window.removeEventListener("keydown", onKey, true);
    };
  }, [live, controlled]);
  return (
    <div
      ref={ref}
      data-key={el.key}
      className={`board-el board-page${live ? " is-live" : ""}`}
      data-board-wheel-frame
      style={boxStyle(el)}
      onDoubleClick={controlled ? undefined : (e) => { e.stopPropagation(); setLive(true); }}
    >
      <div className="board-page-head">
        <PageFavicon className="h-4 w-4" />
        <span className="board-page-title" title={title}>{title}</span>
        <span className="board-page-caption" title={caption || undefined}>{caption}</span>
        {live ? (
          <button type="button" data-page-action className="board-page-act" onClick={() => setLive(false)}>
            Done <KeyCap size="xs">Esc</KeyCap>
          </button>
        ) : !controlled ? (
          <button type="button" data-page-action className="board-page-act" onClick={() => setLive(true)}>Interact</button>
        ) : null}
        <a data-page-action className="board-page-act" href={pageShareUrl(slug)} target="_blank" rel="noopener noreferrer" title="Open in a new tab" aria-label="Open in a new tab">
          <ArrowUpRight size={15} strokeWidth={1.75} />
        </a>
      </div>
      <div className="board-page-body">{slug ? <PublishedPageEmbed slug={slug} fill /> : null}</div>
    </div>
  );
});

/** One element, dispatched by kind. Connectors are drawn by ConnectorView with their ends. */
export const BoardElementView = memo(function BoardElementView(props: ViewProps & PageLiveProps & FrameProps & { interactive?: boolean }) {
  switch (props.el.kind) {
    case "sticky": return <StickyView {...props} />;
    case "text": return <TextView {...props} />;
    case "shape": return <ShapeView {...props} />;
    case "frame": return <FrameView {...props} />;
    case "pen": return <PenView el={props.el} />;
    case "image": return <ImageView el={props.el} />;
    case "stamp": return <StampView el={props.el} />;
    case "card": return <CardView el={props.el} interactive={props.interactive} />;
    case "page": return <PageView el={props.el} pageLive={props.pageLive} onPageLive={props.onPageLive} />;
    default: return null;
  }
});
