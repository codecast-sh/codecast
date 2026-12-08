import { bodiesBySlug } from "../../content/loaders";

/** Chapter markdown bodies: every ./content/<slug>.md, by slug (Vite-only, like guideContent.ts). */
const CONTENT = bodiesBySlug(import.meta.glob("./content/*.md", { query: "?raw", import: "default", eager: true }));

export function getChapterContent(slug: string): string | undefined {
  return CONTENT[slug];
}
