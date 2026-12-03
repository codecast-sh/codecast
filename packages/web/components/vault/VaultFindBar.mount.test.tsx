// Find in note must never touch the note's DOM. React owns those text nodes:
// a find that splits them into <mark> wrappers leaves React holding nodes that
// are no longer in the page, so the next time the note re-renders (a task
// toggled, a live edit synced, another note opened) React's removeChild throws
// "The node to be removed is not a child of this node" and the pane falls into
// its error boundary. Mounted in jsdom.
// Run: bun test --timeout 120000 components/vault/VaultFindBar.mount.test.tsx
import { afterAll, afterEach, beforeAll, expect, test } from "bun:test";
import { closeDomWindow } from "../../test-helpers/domGlobals";

let React: typeof import("react");
let act: typeof import("react").act;
let createRoot: typeof import("react-dom/client").createRoot;
let VaultFindBar: typeof import("./VaultFindBar").VaultFindBar;
let dom: import("jsdom").JSDOM;

beforeAll(async () => {
  const { JSDOM } = await import("jsdom");
  dom = new JSDOM("<!doctype html><html><body><div id='root'></div></body></html>", { url: "https://local.codecast.sh" });
  const w = dom.window as any;
  for (const key of ["window", "document", "navigator", "HTMLElement", "Element", "Node", "NodeFilter", "Event", "KeyboardEvent", "Range", "MutationObserver", "getComputedStyle"]) {
    Object.defineProperty(globalThis, key, { value: w[key], configurable: true, writable: true });
  }
  w.HTMLElement.prototype.scrollIntoView = () => {};
  w.Range.prototype.getBoundingClientRect = () => ({ top: 0, bottom: 0, left: 0, right: 0, width: 0, height: 0 });
  (globalThis as any).requestAnimationFrame = (cb: () => void) => setTimeout(cb, 0);
  (globalThis as any).IS_REACT_ACT_ENVIRONMENT = true;
  React = await import("react");
  act = React.act;
  ({ createRoot } = await import("react-dom/client"));
  ({ VaultFindBar } = await import("./VaultFindBar"));
});

afterAll(() => closeDomWindow(dom));

let root: import("react-dom/client").Root | null = null;
afterEach(() => {
  if (root) act(() => root!.unmount());
  root = null;
});

/** Each item is a list entry's text; `bold` adds a bold word after it, the way
 *  a markdown item mixes text nodes and inline elements. */
function Page({ items, bold }: { items: string[]; bold?: string }) {
  return React.createElement(
    "div",
    null,
    React.createElement(
      "div",
      { "data-vault-note-scroll": "" },
      React.createElement(
        "ul",
        null,
        ...items.map((t, i) => React.createElement("li", { key: i }, t || null, bold ? React.createElement("b", null, bold) : null)),
      ),
    ),
    React.createElement(VaultFindBar, { onClose: () => {} }),
  );
}

function type(text: string) {
  const input = document.querySelector("input") as HTMLInputElement;
  const setter = Object.getOwnPropertyDescriptor((window as any).HTMLInputElement.prototype, "value")!.set!;
  act(() => {
    setter.call(input, text);
    input.dispatchEvent(new (window as any).Event("input", { bubbles: true }));
  });
}

const counter = () => [...document.querySelectorAll("span")].map((s) => s.textContent).find((t) => t && /\d+\/\d+/.test(t));

function mount(items: string[]) {
  const host = document.getElementById("root")!;
  root = createRoot(host);
  act(() => root!.render(React.createElement(Page, { items })));
}

test("a search leaves the note's DOM as React built it", () => {
  mount(["alpha", "beta gamma"]);
  const before = document.querySelector("ul")!.innerHTML;
  type("beta");
  expect(counter()).toBe("1/1");
  expect(document.querySelector("ul")!.innerHTML).toBe(before);
  expect(document.querySelector("mark")).toBeNull();
});

test("the note can drop matched text from an item while the find is open", () => {
  const host = document.getElementById("root")!;
  root = createRoot(host);
  act(() => root!.render(React.createElement(Page, { items: ["alpha", "beta gamma"], bold: "!" })));
  type("beta");
  // React removes the "beta gamma" text node it created; the find must not
  // have swapped it for nodes React never saw.
  expect(() => act(() => root!.render(React.createElement(Page, { items: ["alpha", ""], bold: "!" })))).not.toThrow();
  expect(document.querySelector("ul")!.textContent).toBe("alpha!!");
});

test("a matched item's text updates on screen, and the count follows the note", async () => {
  mount(["alpha", "beta gamma"]);
  type("beta");
  act(() => root!.render(React.createElement(Page, { items: ["alpha", "beta gamma", "beta delta"] })));
  // The find hears the note change through a MutationObserver (a microtask).
  await act(async () => {
    await new Promise((r) => setTimeout(r, 0));
  });
  expect(document.querySelector("ul")!.textContent).toBe("alphabeta gammabeta delta");
  expect(counter()).toBe("1/2");
});
