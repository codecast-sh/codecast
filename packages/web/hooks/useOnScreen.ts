import { useCallback, useState } from "react";

/** True from the first time the element comes near the screen. */
export function useOnScreen(): [boolean, (el: Element | null) => (() => void) | void] {
  const [seen, setSeen] = useState(false);
  const watch = useCallback((el: Element | null) => {
    if (!el) return;
    if (typeof IntersectionObserver === "undefined") { setSeen(true); return; }
    const observer = new IntersectionObserver((hits) => {
      if (!hits.some((h) => h.isIntersecting)) return;
      setSeen(true);
      observer.disconnect();
    }, { rootMargin: "300px" });
    observer.observe(el);
    return () => observer.disconnect();
  }, []);
  return [seen, watch];
}
