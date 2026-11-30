// ct-103706: the first click on "View all" did nothing. The footer's padding sat
// on a wrapping <div>, so most of the bordered footer strip looked clickable
// but only the narrow text line inside it was the button (replay rp-31224: the
// first click landed on the div, the second on the button). The whole footer
// strip has to be the button: no padding between the strip's border and it.
// Run: bun test components/notifications/NotificationList.viewAll.test.tsx
import { describe, expect, test } from "bun:test";
import { JSDOM } from "jsdom";
import { renderToStaticMarkup } from "react-dom/server";
import { NotificationList } from "./NotificationList";

const PADDING = /(^|\s)(p|px|py|pt|pb|pl|pr)-\S+/;

describe("NotificationList View all", () => {
  test("the whole footer strip is the View all button", () => {
    const html = renderToStaticMarkup(
      <NotificationList
        notifications={[{ _id: "n1", type: "permission_request", message: "npm test", created_at: Date.now(), read: false }]}
        unreadCount={1}
        onOpen={() => {}}
        onViewAll={() => {}}
      />,
    );
    const doc = new JSDOM(html).window.document;
    const button = [...doc.querySelectorAll("button")].find((b) => b.textContent?.trim() === "View all");
    expect(button).toBeDefined();

    // Walk from the button up to the footer strip (the element carrying the
    // top border). Every element between, the strip included, must leave the
    // padding to the button, or that padding is a dead click zone.
    const deadZones: string[] = [];
    let el: Element | null = button!;
    while (el && !el.className.includes("border-t")) {
      el = el.parentElement;
      if (el && PADDING.test(el.className)) deadZones.push(`<${el.tagName.toLowerCase()} class="${el.className}">`);
    }
    expect(el).not.toBeNull();
    expect(deadZones).toEqual([]);
  });
});
