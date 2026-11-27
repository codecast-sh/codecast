import { afterAll, expect, test } from "bun:test";
import { act } from "react";
import { JSDOM } from "jsdom";
import { MemoryRouter } from "react-router";
import { replaceGlobals } from "../../test-helpers/globals";
import { closeDomWindow } from "../../test-helpers/domGlobals";

// ct-102748: a session reference in chat whose row is still loading stayed
// inert. The href is already known from the id and type, so the card must
// offer its Open link (and a click must open something) before the row lands.
const dom = new JSDOM("<!doctype html><html><body></body></html>", { pretendToBeVisual: true, url: "https://codecast.sh/inbox" });
const restoreGlobals = replaceGlobals({
  window: Object.assign(dom.window, { innerWidth: 1400 }),
  document: dom.window.document,
  navigator: dom.window.navigator,
  HTMLElement: dom.window.HTMLElement,
  Element: dom.window.Element,
  Node: dom.window.Node,
  localStorage: dom.window.localStorage,
  getComputedStyle: dom.window.getComputedStyle.bind(dom.window),
  requestAnimationFrame: (cb: FrameRequestCallback) => setTimeout(() => cb(0), 0) as unknown as number,
  cancelAnimationFrame: (id: number) => clearTimeout(id),
  ResizeObserver: class { observe() {} disconnect() {} },
  IS_REACT_ACT_ENVIRONMENT: true,
});
const { createRoot } = await import("react-dom/client");
const { ObjectCardFrame } = await import("../EntityObjectCard");
afterAll(() => { closeDomWindow(dom); restoreGlobals(); });

const ID = "jx71cz6q70spb5ggbzwcp9g0k58jg7g6";
const accent = { text: "", border: "", borderOpen: "", borderHover: "", hoverText: "", ring: "", strip: "", stripOpen: "", stripBorder: "", chevronHover: "" } as any;

test("a session card still loading its row offers the Open link its href already names", async () => {
  const container = document.createElement("div");
  document.body.appendChild(container);
  const root = createRoot(container);
  await act(() => root.render(
    <MemoryRouter initialEntries={["/inbox"]}>
      <ObjectCardFrame
        accent={accent}
        count={1}
        ariaLabel={`Session: ${ID}`}
        href={`/conversation/${ID}`}
        openLabel="Open session"
        footerId={ID}
        resolved={false}
        served={false}
        flatBody={() => null}
        header={{ icon: null, title: ID }}
        detail={null}
      />
    </MemoryRouter>,
  ));
  const open = [...container.querySelectorAll("a")].find((a) => a.getAttribute("title") === "Open session");
  expect(open?.getAttribute("href")).toContain(`/conversation/${ID}`);

  // A click on the card itself follows that link instead of toggling an empty detail.
  let followed = 0;
  open!.addEventListener("click", (e) => { followed++; e.preventDefault(); });
  const card = container.querySelector<HTMLElement>("[role=button]")!;
  await act(() => { card.dispatchEvent(new window.MouseEvent("click", { bubbles: true })); });
  expect(followed).toBe(1);
  expect(card.getAttribute("aria-expanded")).toBe("false");
  await act(() => root.unmount());
});
