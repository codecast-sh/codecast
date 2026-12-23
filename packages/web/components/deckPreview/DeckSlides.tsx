// The slides of a deck, one under the other. Only the slides near the view are drawn in full: every other slide
// holds its exact space (the deck's aspect ratio is known) and says what it holds in text that a screen reader
// and find in page can read, so a stall is not possible however long the deck is and memory stays flat. A slide
// leaves the page again when it is far from the view. Every slide is a labelled region, and its title a heading.
import { memo, useMemo, useReducer, useRef, useState } from "react";
import { useT } from "../../hooks/useI18n";
import { useWatchEffect } from "../../hooks/useWatchEffect";
import { paced } from "../filePreview/pace";
import type { DeckPreviewData, Slide } from "./model";
import { SlideBody } from "./SlideView";
import { fillStyle, outlineOf, type Draw } from "./slideStyle";

/** Slides drawn before the page has said which are near. */
const FIRST_DRAWN = 3;
/** Slides put on the page at once, and then in pieces of this many as the pacer lets them through: 1,000 at once was a task of 110 ms. */
const FIRST_SLIDES = 100;
const SLIDE_PIECE = 200;
/** What a piece of slides costs the pacer (its frame holds 2,000 units). */
const PIECE_UNITS = 1_000;

const SlideCard = memo(function SlideCard({ slide, index, total, data, urls, near }: { slide: Slide; index: number; total: number; data: DeckPreviewData; urls: string[]; near: boolean }) {
  const t = useT();
  const number = index + 1;
  const label = `${t("Slide {n} of {total}", { n: String(number), total: String(total) })}${slide.title ? `: ${slide.title}` : ""}`;
  const d: Draw = { cx: data.cx, urls, number };
  const outline = useMemo(() => (near ? "" : outlineOf(slide)), [near, slide]);
  return (
    <section className="dk-slide" aria-label={label} data-dk-slot={index}>
      <div className="dk-bar">
        <span className="dk-num">{number}</span>
        {slide.hidden && <span className="dk-hidden">{t("Hidden")}</span>}
      </div>
      <div className="dk-frame" style={{ aspectRatio: `${data.cx} / ${data.cy}`, ...fillStyle(slide.bg ?? { k: "solid", c: "#ffffff" }, urls) }}>
        {near ? (
          <SlideBody slide={slide} layers={data.layers} d={d} />
        ) : (
          <div className="dk-outline">
            {slide.title && <h3>{slide.title}</h3>}
            {outline && <p>{outline}</p>}
          </div>
        )}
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

type NearAction = { on: number[]; off: number[] };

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
  const [near, apply] = useReducer((set: Set<number>, a: NearAction) => {
    if (a.on.every((i) => set.has(i)) && a.off.every((i) => !set.has(i))) return set;
    const next = new Set(set);
    a.on.forEach((i) => next.add(i));
    a.off.forEach((i) => next.delete(i));
    return next;
  }, undefined, () => new Set(Array.from({ length: Math.min(FIRST_DRAWN, slides.length) }, (_, i) => i)));
  const root = useRef<HTMLDivElement>(null);
  // A long deck is put on the page a piece at a time, every slide in the end and in order; each undrawn slide is only its shell.
  const [onPage, setOnPage] = useState(FIRST_SLIDES);
  useWatchEffect(() => {
    if (onPage >= slides.length) return;
    return paced(PIECE_UNITS, () => setOnPage((n) => n + SLIDE_PIECE));
  }, [onPage, slides.length]);
  const count = Math.min(onPage, slides.length);

  useWatchEffect(() => {
    const box = root.current;
    if (!watching || !box) return;
    // A slide is near when it is within one screen and a half of the view, so it is drawn before it is reached.
    const observer = new IntersectionObserver(
      (entries) => {
        const on: number[] = [];
        const off: number[] = [];
        for (const e of entries) {
          const i = Number((e.target as HTMLElement).dataset.dkSlot);
          if (Number.isInteger(i)) (e.isIntersecting ? on : off).push(i);
        }
        apply({ on, off });
      },
      { root: scroll.current, rootMargin: "150% 0px" },
    );
    box.querySelectorAll("[data-dk-slot]").forEach((el) => observer.observe(el));
    return () => observer.disconnect();
  }, [watching, slides, scroll, count]);

  return (
    <div className="dk-slides" ref={root}>
      {slides.slice(0, count).map((slide, i) => (
        <SlideCard key={i} slide={slide} index={i} total={slides.length} data={data} urls={urls} near={!watching || near.has(i)} />
      ))}
    </div>
  );
}
