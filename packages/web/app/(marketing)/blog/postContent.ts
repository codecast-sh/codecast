import { bodiesBySlug } from "../content/loaders";

/** Post markdown bodies: every ./content/<slug>.md, by slug (Vite-only, like guideContent.ts). */
const CONTENT = bodiesBySlug(import.meta.glob("./content/*.md", { query: "?raw", import: "default", eager: true }));

export function getPostContent(slug: string): string | undefined {
  return CONTENT[slug];
}
