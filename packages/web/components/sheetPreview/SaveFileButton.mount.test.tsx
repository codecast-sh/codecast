// Download saves a file only when what comes back is the file. A refusal (an expired address answers 401) is never
// saved under the file's name, and the button says it failed.
// Run: bun test components/sheetPreview/SaveFileButton.mount.test.tsx
import { afterAll, beforeAll, beforeEach, expect, setDefaultTimeout, test } from "bun:test";
import { closeDomWindow } from "../../test-helpers/domGlobals";

let React: typeof import("react");
let act: typeof import("react").act;
let createRoot: typeof import("react-dom/client").createRoot;
let SaveFileButton: typeof import("./SaveFileButton").SaveFileButton;
let dom: import("jsdom").JSDOM;
// Loaded before the page exists, as the store behind it reads the browser only when there is one.
await import("../../hooks/useI18n");
let realCreate: typeof document.createElement;

// The setup loads jsdom and React, which takes longer than the 5 second default on a busy machine.
setDefaultTimeout(120_000);
beforeAll(async () => {
  const { JSDOM } = await import("jsdom");
  dom = new JSDOM("<!doctype html><html><body></body></html>", { url: "https://local.codecast.sh", pretendToBeVisual: true });
  for (const key of ["window", "document", "navigator", "HTMLElement", "Element", "Node", "Event", "MouseEvent"]) {
    Object.defineProperty(globalThis, key, { value: (dom.window as any)[key], configurable: true, writable: true });
  }
  (globalThis as any).IS_REACT_ACT_ENVIRONMENT = true;
  React = await import("react");
  act = React.act;
  ({ createRoot } = await import("react-dom/client"));
  ({ SaveFileButton } = await import("./SaveFileButton"));
  realCreate = document.createElement.bind(document);
});
const realFetch = globalThis.fetch;
afterAll(() => {
  globalThis.fetch = realFetch;
  document.createElement = realCreate;
  closeDomWindow(dom);
});

let asked: string[] = [];
let saved: string[] = [];
let opened: string[] = [];
let answer: (url: string) => Response | Promise<Response>;

beforeEach(() => {
  asked = [];
  saved = [];
  opened = [];
  answer = () => new Response("workbook bytes");
  globalThis.fetch = ((url: string) => { asked.push(url); return Promise.resolve(answer(url)); }) as unknown as typeof fetch;
  (globalThis as any).URL.createObjectURL = () => "blob:x";
  (globalThis as any).URL.revokeObjectURL = () => {};
  document.createElement = ((tag: string) => {
    const el = realCreate(tag);
    if (tag === "a") (el as HTMLAnchorElement).click = () => void saved.push((el as HTMLAnchorElement).download);
    return el;
  }) as typeof document.createElement;
  (window as any).open = (url: string) => void opened.push(url);
});

async function mount(props: Parameters<typeof SaveFileButton>[0]) {
  const host = document.createElement("div");
  document.body.appendChild(host);
  const root = createRoot(host);
  await act(async () => root.render(<SaveFileButton {...props} />));
  const button = () => host.querySelector("button") as HTMLButtonElement;
  const press = () => act(async () => { button().click(); });
  return { root, button, press, host };
}

test("a file that comes back is saved under its name", async () => {
  const { press, button, root } = await mount({ url: "https://files/q3", name: "q3.xlsx" });
  await press();
  expect(asked).toEqual(["https://files/q3"]);
  expect(saved).toEqual(["q3.xlsx"]);
  expect(button().textContent).toBe("Download");
  act(() => root.unmount());
});

test("a 401 saves nothing, opens nothing, and the button says it failed", async () => {
  answer = () => new Response("expired", { status: 401 });
  const { press, button, root } = await mount({ url: "https://files/q3", name: "q3.xlsx" });
  await press();
  expect(saved).toEqual([]);
  expect(opened).toEqual([]);
  expect(button().textContent).toBe("Couldn't download. Try again");
  expect(button().disabled).toBe(false);
  // Another press tries again, and a good answer clears it.
  answer = () => new Response("workbook bytes");
  await press();
  expect(saved).toEqual(["q3.xlsx"]);
  expect(button().textContent).toBe("Download");
  act(() => root.unmount());
});

test("the address is asked for as the button is pressed, once for each press", async () => {
  let n = 0;
  const { press, root } = await mount({ url: () => `https://files/q3?cap=${++n}`, name: "q3.xlsx" });
  expect(n).toBe(0);
  await press();
  await press();
  expect(asked).toEqual(["https://files/q3?cap=1", "https://files/q3?cap=2"]);
  act(() => root.unmount());
});

test("no address to be had is a failure, not a download of nothing", async () => {
  const { press, button, root } = await mount({ url: async () => null, name: "q3.xlsx" });
  await press();
  expect(asked).toEqual([]);
  expect(saved).toEqual([]);
  expect(button().textContent).toBe("Couldn't download. Try again");
  act(() => root.unmount());
});

test("when the bytes cannot be fetched from here, the plain address is opened", async () => {
  globalThis.fetch = (() => Promise.reject(new TypeError("Failed to fetch"))) as unknown as typeof fetch;
  const { press, button, root } = await mount({ url: "https://files/q3", name: "q3.xlsx" });
  await press();
  expect(opened).toEqual(["https://files/q3"]);
  expect(saved).toEqual([]);
  expect(button().textContent).toBe("Download");
  act(() => root.unmount());
});

test("the press reports the save, even one that then fails", async () => {
  let reported = 0;
  answer = () => new Response("no", { status: 403 });
  const { press, root } = await mount({ url: "https://files/q3", name: "q3.xlsx", onSave: () => void reported++ });
  await press();
  expect(reported).toBe(1);
  act(() => root.unmount());
});
