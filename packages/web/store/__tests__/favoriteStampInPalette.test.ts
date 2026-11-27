import { describe, expect, test } from "bun:test";
import { formatDateSmart } from "@codecast/shared/time";
import { useInboxStore } from "../inboxStore";

// ct-102639 / eg-5664: "RangeError: Invalid time value" opening the command
// palette. Its Favorites group formats each favorite's `updated_at`
// (CommandPalette.tsx, `formatDateSmart(fav.updated_at, Date.now())`).
// Favoriting a session the inbox holds only as a `sessions` row makes
// toggleFavorite build a stub conversation `{ _id }` and copy it onto the
// favorites list, so the optimistic favorite has no `updated_at`.
const ID = "a".repeat(32);
const UPDATED = Date.UTC(2026, 9, 1, 12);
const NOW = Date.UTC(2026, 10, 27, 12);

describe("a session favorited from the inbox, shown in the palette's Favorites", () => {
  test("its stamp formats without throwing and names when it was updated", () => {
    useInboxStore.setState({
      sessions: { [ID]: { _id: ID, session_id: "sess-a", title: "Inbox only", updated_at: UPDATED, message_count: 3 } },
      conversations: {},
      favorites: [],
      pending: {},
      clientState: {},
    } as any);

    (useInboxStore.getState() as any).toggleFavorite(ID);
    const fav = (useInboxStore.getState() as any).favorites.find((f: any) => f._id === ID);
    expect(fav).toBeDefined();

    // The exact call the palette's Favorites row makes.
    let stamp: string | Error;
    try { stamp = formatDateSmart(fav.updated_at, NOW); } catch (e) { stamp = e as Error; }
    expect(stamp).toBe(formatDateSmart(UPDATED, NOW));
  });
});
