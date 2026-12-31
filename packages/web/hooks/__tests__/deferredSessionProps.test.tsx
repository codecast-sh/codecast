import { expect, test } from "bun:test";
import { JSDOM } from "jsdom";
import { closeDomWindow } from "../../test-helpers/domGlobals";

test("a deferred switch keeps the visible session's prompt and actions together", async () => {
  const dom = new JSDOM("<!doctype html><div id=root></div>", { pretendToBeVisual: true });
  Object.assign(globalThis, { window: dom.window, document: dom.window.document });
  const React = await import("react");
  const { createRoot } = await import("react-dom/client");
  const { flushSync } = await import("react-dom");
  const { useDeferredSessionProps } = await import("../useBoundedDeferredValue");
  const host = document.getElementById("root")!;
  const root = createRoot(host);
  const calls: string[] = [];
  let draws = 0;
  type Props = { sessionId: string; prompt: string; dismiss: () => void };
  const Body = React.memo(function Body({ sessionId, prompt, dismiss }: Props) {
    draws++;
    return <button onClick={dismiss}>{sessionId}/{prompt}</button>;
  });
  function Pane(props: Props) {
    const visible = useDeferredSessionProps(props);
    return <Body {...visible} />;
  }
  const show = (id: string, prompt: string) => flushSync(() => {
    root.render(<Pane sessionId={id} prompt={prompt} dismiss={() => calls.push(id + prompt)} />);
  });
  try {
    show("A", "1");
    show("A", "2");
    expect(host.textContent).toBe("A/2");
    const before = draws;
    show("B", "3");
    host.querySelector("button")!.click();
    expect(calls).toEqual(["A2"]);
    expect(host.textContent).toBe("A/2");
    expect(draws).toBe(before);
    const env = globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT?: boolean };
    const previous = env.IS_REACT_ACT_ENVIRONMENT;
    try {
      env.IS_REACT_ACT_ENVIRONMENT = true;
      await React.act(async () => { show("B", "4"); });
    } finally {
      if (previous === undefined) delete env.IS_REACT_ACT_ENVIRONMENT;
      else env.IS_REACT_ACT_ENVIRONMENT = previous;
    }
    expect(host.textContent).toBe("B/4");
    host.querySelector("button")!.click();
    expect(calls).toEqual(["A2", "B4"]);
  } finally {
    flushSync(() => root.unmount());
    closeDomWindow(dom);
  }
});
