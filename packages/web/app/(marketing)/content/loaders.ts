import { lazy, type ComponentType, type LazyExoticComponent } from "react";
import { loadedModule } from "../../../lib/lazyNamed";

/**
 * Figures for markdown pages. A page's markdown places one with a fence:
 *
 *   ```figure
 *   LoopFigure
 *   The caption shown under the figure.
 *   ```
 *
 * Each page's figures are named exports of figures/<slug>.tsx in its section
 * (blog/figures, documentation/guides/figures), built on blog/figureKit.tsx,
 * so a page loads only its own. `loaders` is that folder's
 * `import.meta.glob("./*.tsx")`.
 */
export function figureLoader(loaders: Record<string, () => Promise<unknown>>) {
  const cache = new Map<string, LazyExoticComponent<ComponentType>>();
  return function figureFor(slug: string, name: string): LazyExoticComponent<ComponentType> | null {
    const load = loaders[`./${slug}.tsx`];
    if (!load) return null;
    const key = `${slug}/${name}`;
    let comp = cache.get(key);
    if (!comp) {
      comp = lazy(async () => {
        const mod = (await loadedModule(load)) as Record<string, ComponentType>;
        const found = mod[name];
        if (!found) throw new Error(`Figure ${key} is not exported from figures/${slug}.tsx`);
        return { default: found };
      });
      cache.set(key, comp);
    }
    return comp;
  };
}

/** Markdown bodies by slug, from a section's `import.meta.glob("./content/*.md", { query: "?raw", import: "default", eager: true })`. */
export function bodiesBySlug(files: Record<string, string>): Record<string, string> {
  return Object.fromEntries(Object.entries(files).map(([path, body]) => [path.replace(/^.*\/|\.md$/g, ""), body]));
}
