// Run: cd packages/web && bun test --isolate hooks/useFollowServerValue.test.tsx
import { afterAll, describe, expect, test } from "bun:test";
import { act } from "react";
import { JSDOM } from "jsdom";
import { replaceGlobals } from "../test-helpers/globals";
import { closeDomWindow } from "../test-helpers/domGlobals";

const dom = new JSDOM("<!doctype html><html><body></body></html>", { url: "https://codecast.sh/" });
const restoreGlobals = replaceGlobals({
  window: dom.window,
  document: dom.window.document,
  navigator: dom.window.navigator,
  HTMLElement: dom.window.HTMLElement,
  Node: dom.window.Node,
  Event: dom.window.Event,
  IS_REACT_ACT_ENVIRONMENT: true,
});

const { useFollowServerValue } = await import("./useFollowServerValue");
const { createRoot } = await import("react-dom/client");

afterAll(() => {
  closeDomWindow(dom);
  restoreGlobals();
});

async function mount(first: string) {
  let value = "";
  let setValue!: (next: string) => void;
  function Probe({ server }: { server: string }) {
    [value, setValue] = useFollowServerValue(server);
    return null;
  }
  const root = createRoot(document.body.appendChild(document.createElement("div")));
  await act(() => root.render(<Probe server={first} />));
  return {
    value: () => value,
    type: (next: string) => act(async () => setValue(next)),
    server: (next: string) => act(() => root.render(<Probe server={next} />)),
    unmount: () => act(() => root.unmount()),
  };
}

describe("useFollowServerValue", () => {
  test("starts from the server value", async () => {
    const m = await mount("mia@example.com");
    expect(m.value()).toBe("mia@example.com");
    await m.unmount();
  });

  test("an untouched field takes the value the server rewrote", async () => {
    const m = await mount("mia@example.com");
    await m.server("Mia");
    expect(m.value()).toBe("Mia");
    await m.unmount();
  });

  test("an edited field keeps what was typed", async () => {
    const m = await mount("mia@example.com");
    await m.type("Mia R");
    await m.server("Mia");
    expect(m.value()).toBe("Mia R");
    await m.unmount();
  });
});
