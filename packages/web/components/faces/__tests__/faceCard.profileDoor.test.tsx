// ct-102783 (rp-28398): the card's largest target, the person's name, is the
// door to their profile. Pressing it must not close the card: the card holds
// the conversation with them, and closing it drops what was being typed.
import { describe, expect, test } from "bun:test";
import { ANN, bar, entry, mount, rowOf } from "./faceRowHarness";

describe("the profile door keeps the conversation", () => {
  test("pressing the name opens the profile and leaves the card and its reply box open", async () => {
    const opened: any[] = [];
    const h = await mount(bar(rowOf([entry(ANN, "Ann")]), { onOpenProfile: (m: any) => opened.push(m) }));
    await h.click(h.circle(ANN));
    expect(h.q(".fc-reply input")).not.toBeNull();
    await h.click(h.q("[data-door]")!);
    expect(opened.map((m) => String(m._id))).toEqual([ANN]);
    expect({ card: h.q("[data-member-card]") !== null, reply: h.q(".fc-reply input") !== null }).toEqual({
      card: true,
      reply: true,
    });
  });
});
