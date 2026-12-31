// Whether an element has scrolled up out of view, for a bar that takes over what it said (a card's answers, a page's
// title).
import { useState, type RefObject } from "react";
import { useWatchEffect } from "./useWatchEffect";

export function useScrolledPast(ref: RefObject<HTMLElement | null>, on = true): boolean {
  const [past, setPast] = useState(false);
  useWatchEffect(() => {
    const el = ref.current;
    if (!on || !el || typeof IntersectionObserver === "undefined") return;
    const io = new IntersectionObserver(([e]) => {
      // Out of view in its upper half means it scrolled up past; a row still
      // below the fold (a long card above it) is not news.
      if (e) setPast(!e.isIntersecting && e.boundingClientRect.top < (e.rootBounds?.height ?? window.innerHeight) / 2);
    }, { threshold: 0 });
    io.observe(el);
    return () => { io.disconnect(); setPast(false); };
  }, [ref, on]);
  return past;
}
