import { expect, test } from "bun:test";
import { ConvexProvider } from "convex/react";
import { renderToStaticMarkup } from "react-dom/server";
import { IMAGE_URLS_PER_QUERY } from "@codecast/shared/files";
import { prefetchStorageImageUrls, useStorageImageUrls } from "./useStorageImageUrl";

// A session with 1,910 images sent them all in one query (2026-12-23). The
// answer had more fields than Convex returns, so every image in it stayed on
// "Loading…" and the same query went out again every few seconds.
test("a long gallery resolves in batches, and a batch that fails holds back only its own images", async () => {
  const ids = Array.from({ length: 1910 }, (_, i) => `img-${i}`);
  const sent: string[][] = [];
  const convex = {
    query: async (_fn: unknown, { storageIds }: { storageIds: string[] }) => {
      sent.push(storageIds);
      if (storageIds.includes("img-0")) throw new Error("Server Error");
      return Object.fromEntries(storageIds.map((id) => [id, `https://files.test/${id}`]));
    },
  } as any;

  prefetchStorageImageUrls(convex, ids);
  await new Promise((done) => setTimeout(done, 0));

  expect(sent.flat()).toEqual(ids);
  expect(Math.max(...sent.map((batch) => batch.length))).toBeLessThanOrEqual(IMAGE_URLS_PER_QUERY);

  let urls: Record<string, string | null> = {};
  function Probe() {
    urls = useStorageImageUrls(ids);
    return null;
  }
  renderToStaticMarkup(<ConvexProvider client={convex}><Probe /></ConvexProvider>);
  expect(Object.keys(urls)).toEqual(ids.slice(IMAGE_URLS_PER_QUERY));
});
