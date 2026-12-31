// The slides of a deck, one under the other. Only the slides near the view are drawn in full, and those only up to a
// budget of what they weigh: when the near slides weigh more, the ones nearest the middle of the view are drawn, those in the
// view first, and the rest keep their outline. Every other slide holds its exact space (the deck's aspect ratio is known) and
// says what it holds in text that a screen reader and find in page can read. What is drawn comes onto the page in pieces
// through the pacer (SlideView.tsx), so how heavy a slide is, and how many are near, never makes one long task, and the page
// stays small however long the deck is. Every slide is a labelled region, and its title a heading.
import { memo, useMemo, useRef, useState } from "react";
import { useT } from "../../hooks/useI18n";
import { useWatchEffect } from "../../hooks/useWatchEffect";
import { paced } from "../filePreview/pace";
import type { DeckPreviewData, Slide } from "./model";
import { SlideDraw } from "./SlideView";
import { NEAR_UNITS, chooseDrawn } from "./slidePieces";
import { fillStyle, type Draw } from "./slideStyle";
import { slideWeight } from "./weight";

/** Slides drawn before the page has said which are near. */
const FIRST_DRAWN = 3;
/** Slides put on the page at once, and then in pieces of this many as the pacer lets them through: 1,000 at once was a task of 110 ms. */
const FIRST_SLIDES = 100;
const SLIDE_PIECE = 200;
/** What a piece of slides costs the pacer (its frame holds 2,000 units). */
const PIECE_UNITS = 1_000;
/** How long the view must be still before the slides drawn are chosen again for where it ended. */
const STILL_MS = 120;

const SlideCard = memo(function SlideCard({ slide, index, total, data, urls, near }: { slide: Slide; index: number; total: number; data: DeckPreviewData; urls: string[]; near: boolean }) {
  const t = useT();
  const number = index + 1;
  const label = `${t("Slide {n} of {total}", { n: String(number), total: String(total) })}${slide.title ? `: ${slide.title}` : ""}`;
  const d = useMemo<Draw>(() => ({ cx: data.cx, urls, number: slide.number ?? number }), [data.cx, urls, slide.number, number]);
  return (
    <section className="dk-slide" aria-label={label} data-dk-slot={index}>
      <div className="dk-bar">
        <span className="dk-num">{number}</span>
        {slide.hidden && <span className="dk-hidden">{t("Hidden")}</span>}
      </div>
      <div className="dk-frame" style={{ aspectRatio: `${data.cx} / ${data.cy}`, ...fillStyle(slide.bg ?? { k: "solid", c: "#ffffff" }, urls) }}>
        <SlideDraw slide={slide} layers={data.layers} d={d} near={near} />
      </div>
      {slide.notes && (
        <details className="dk-notes">
          <summary>{t("Notes")}</summary>
          <div className="dk-notes-body">{slide.notes}</div>
        </details>
      )}
    </section>
  );
});

const sameSet = (a: Set<number>, b: Set<number>) => a.size === b.size && [...a].every((i) => b.has(i));

export function DeckSlides({ data, scroll }: { data: DeckPreviewData; scroll: React.RefObject<HTMLDivElement | null> }) {
  const { slides, images } = data;
  const [urls, setUrls] = useState<string[]>([]);
  // One object URL for each picture, made here and released here, however many places the deck draws it in.
  useWatchEffect(() => {
    const made = images.map((image) => URL.createObjectURL(new Blob([image.bytes as BlobPart], { type: image.type })));
    setUrls(made);
    return () => made.forEach((url) => URL.revokeObjectURL(url));
  }, [images]);

  const watching = typeof IntersectionObserver !== "undefined";
  const first = () => new Set(Array.from({ length: Math.min(FIRST_DRAWN, slides.length) }, (_, i) => i));
  /** The slides drawn: of those near the view, the nearest within the budget. */
  const [drawn, setDrawn] = useState(first);
  /** The slides near the view (within a screen and a half of it), by their place in the deck, with the elements that hold them. */
  const near = useRef(new Map<number, Element>());
  const root = useRef<HTMLDivElement>(null);
  // A long deck is put on the page a piece at a time, every slide in the end and in order; each undrawn slide is only its shell.
  const [onPage, setOnPage] = useState(FIRST_SLIDES);
  useWatchEffect(() => {
    if (onPage >= slides.length) return;
    return paced(PIECE_UNITS, () => setOnPage((n) => n + SLIDE_PIECE));
  }, [onPage, slides.length]);
  const count = Math.min(onPage, slides.length);

  // Another deck in the same card starts over.
  const was = useRef(slides);
  useWatchEffect(() => {
    if (was.current === slides) return;
    was.current = slides;
    near.current.clear();
    setDrawn(first());
  }, [slides]);

  useWatchEffect(() => {
    const box = root.current;
    if (!watching || !box) return;
    const weightOf = (i: number) => slideWeight(slides[i], data.layers);
    /** Chooses again which of the near slides are drawn. Where they are is read only when they weigh more than the budget. */
    const choose = () => {
      const items = [...near.current.keys()].map((i) => ({ i, weight: weightOf(i) }));
      let ranked = items.sort((a, b) => a.i - b.i);
      if (items.reduce((n, x) => n + x.weight, 0) > NEAR_UNITS) {
        const bounds = scroll.current?.getBoundingClientRect() ?? { top: 0, bottom: window.innerHeight };
        const mid = (bounds.top + bounds.bottom) / 2;
        const place = new Map(items.map((x) => {
          const r = near.current.get(x.i)!.getBoundingClientRect();
          return [x.i, { gap: Math.max(0, bounds.top - r.bottom, r.top - bounds.bottom), far: Math.abs((r.top + r.bottom) / 2 - mid) }] as const;
        }));
        ranked = items.sort((a, b) => place.get(a.i)!.gap - place.get(b.i)!.gap || place.get(a.i)!.far - place.get(b.i)!.far);
      }
      const next = chooseDrawn(ranked, NEAR_UNITS);
      setDrawn((prev) => (sameSet(prev, next) ? prev : next));
    };
    // A slide is near when it is within one screen and a half of the view, so it is drawn before it is reached.
    const observer = new IntersectionObserver(
      (entries) => {
        for (const e of entries) {
          const i = Number((e.target as HTMLElement).dataset.dkSlot);
          if (!Number.isInteger(i)) continue;
          if (e.isIntersecting) near.current.set(i, e.target);
          else near.current.delete(i);
        }
        choose();
      },
      { root: scroll.current, rootMargin: "150% 0px" },
    );
    box.querySelectorAll("[data-dk-slot]").forEach((el) => observer.observe(el));
    // When the view comes to rest, or is resized, the nearest are chosen again: those in it first.
    let timer: ReturnType<typeof setTimeout> | undefined;
    const rest = () => {
      clearTimeout(timer);
      timer = setTimeout(choose, STILL_MS);
    };
    const area = scroll.current;
    area?.addEventListener("scroll", rest, { passive: true });
    // A resize changes which slides are in the view and how heavy the near ones are to lay out, and no slide crosses an edge to say so.
    const sizer = typeof ResizeObserver !== "undefined" && area ? new ResizeObserver(rest) : undefined;
    if (area) sizer?.observe(area);
    return () => {
      observer.disconnect();
      sizer?.disconnect();
      clearTimeout(timer);
      area?.removeEventListener("scroll", rest);
    };
  }, [watching, slides, scroll, count]);

  // Without a way to tell which slides are near, the first of them are drawn, within the same budget.
  const fallback = useMemo(() => (watching ? undefined : chooseDrawn(slides.slice(0, count).map((s, i) => ({ i, weight: slideWeight(s, data.layers) })), NEAR_UNITS)), [watching, slides, count, data.layers]);
  const isNear = (i: number) => (fallback ? fallback.has(i) : drawn.has(i));

  return (
    <div className="dk-slides" ref={root}>
      {slides.slice(0, count).map((slide, i) => (
        <SlideCard key={i} slide={slide} index={i} total={slides.length} data={data} urls={urls} near={isNear(i)} />
      ))}
    </div>
  );
}
