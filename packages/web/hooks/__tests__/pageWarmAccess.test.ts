import { expect, test } from "bun:test";
import { useInboxStore } from "../../store/inboxStore";
import { applyPageInfo } from "../pageEmbedQuery";

test("a slug-only warm read cannot revoke decision access in either order", () => {
  const before = (useInboxStore.getState() as any).pageEmbeds;
  const slug = "warmtest123";
  const access = { slug, gated: true, k: "test", version: 1 };
  const locked = { slug, gated: true, locked: true as const };
  const row = () => (useInboxStore.getState() as any).pageEmbeds[slug];
  try {
    for (const first of [true, false]) {
      applyPageInfo([{ slug, gated: false, version: 1 }], "publicOnly");
      if (first) {
        applyPageInfo([locked], "publicOnly");
        expect(row().locked).toBe(true);
      }
      applyPageInfo([access]);
      if (!first) applyPageInfo([locked], "publicOnly");
      expect(row().k).toBe("test");
      expect(row().locked).toBeUndefined();
      applyPageInfo([locked]);
      expect(row().locked).toBe(true);
      expect(row().k).toBeUndefined();
      applyPageInfo([access]);
      applyPageInfo([{ slug, missing: true }], "publicOnly");
      expect(row().missing).toBe(true);
      expect(row().k).toBeUndefined();
    }
  } finally {
    useInboxStore.setState({ pageEmbeds: before } as any);
  }
});
