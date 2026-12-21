import { bodiesBySlug } from "../../content/loaders";

/**
 * Guide markdown bodies: every ./content/<slug>.md, by slug. Split from the
 * registry (guides.ts) because import.meta.glob is Vite-only; the Bun-run
 * server and tests import the registry through lib/seoRoutes.
 */
const CONTENT = bodiesBySlug(import.meta.glob("./content/*.md", { query: "?raw", import: "default", eager: true }));

export function getGuideContent(slug: string): string | undefined {
  return CONTENT[slug];
}
