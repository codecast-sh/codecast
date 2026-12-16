import { afterEach, describe, expect, mock, test } from "bun:test";
import { AUTH_JWT_STORAGE_KEY } from "../localAuth";
import { openCardIn } from "../threadRows";
import type { ThreadCardModel } from "../threadCards";

// Threads' open gesture (the row tool, the `o` key) on a page discussion opens
// the page signed in, as the card's own "Open page" link does, rather than
// pushing the bare /a/<slug> into the app's router (ct-112306).
describe("openCardIn on a page card", () => {
  const g = globalThis as any;
  const saved = { window: g.window, localStorage: g.localStorage };
  afterEach(() => {
    g.window = saved.window;
    g.localStorage = saved.localStorage;
  });

  test("opens the page through the sign-in relay in its own tab, never the router", () => {
    const open = mock(() => null);
    g.window = { location: { origin: "https://codecast.sh" }, open };
    g.localStorage = { getItem: (k: string) => (k === AUTH_JWT_STORAGE_KEY ? "jwt" : null) };
    const push = mock(() => {});
    openCardIn({ kind: "page", href: "/a/abc123", source: { root_key: "art1" } } as unknown as ThreadCardModel, { push });
    expect(push).not.toHaveBeenCalled();
    expect(open).toHaveBeenCalledTimes(1);
    const url = new URL((open.mock.calls[0] as unknown as [string])[0]);
    expect(url.pathname).toBe("/pages/auth");
    expect(url.searchParams.get("slug")).toBe("abc123");
    expect(url.searchParams.get("go")).toBe("1");
  });

  test("a page whose slug has not synced still opens somewhere: its href, the gallery", () => {
    const open = mock(() => null);
    g.window = { location: { origin: "https://codecast.sh" }, open };
    const push = mock(() => {});
    openCardIn({ kind: "page", href: "/pages", source: { root_key: "art1" } } as unknown as ThreadCardModel, { push });
    expect(open).not.toHaveBeenCalled();
    expect(push).toHaveBeenCalledWith("/pages");
  });
});
