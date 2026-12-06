// ct-106401: a quick double Escape meant to close a picture viewer must not
// also close the detail (a decision, a task) open underneath it. The viewer is
// aria-modal, so the first Escape is the viewer's; the second, arriving right
// after the viewer closed, was taken by useDetailEscClose and navigated away.
// Run: cd packages/web && bun test --isolate hooks/__tests__/detailEscAfterViewer.test.tsx
import { afterEach, expect, test } from "bun:test";
import { installModernDom } from "../../test-helpers/modernDom";

installModernDom("https://app.test/decisions/sd-5618");

const React = await import("react");
const { act, useState } = React;
const { createRoot } = await import("react-dom/client");
const { useDetailEscClose } = await import("../useDetailEscClose");
const { ImageLightbox } = await import("../../components/ImageGallery");

const host = document.createElement("div");
document.body.append(host);
let root: ReturnType<typeof createRoot> | null = null;
afterEach(async () => {
  if (root) await act(() => root!.unmount());
  root = null;
});

const pressEscape = () =>
  act(async () => {
    document.body.dispatchEvent(new window.KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true }));
  });

test("the second of two quick Escapes, closing a picture viewer, leaves the decision open", async () => {
  let closes = 0;
  const close = () => { closes++; };
  function Detail() {
    const ref = useDetailEscClose(true, close);
    const [viewer, setViewer] = useState(true);
    return (
      <div ref={ref}>
        <p>Decision sd-5618</p>
        {viewer && <ImageLightbox src="https://app.test/shot.png" onClose={() => setViewer(false)} />}
      </div>
    );
  }
  root = createRoot(host);
  await act(() => root!.render(<Detail />));
  expect(document.querySelector('[aria-modal="true"]')).toBeTruthy();

  // First Escape: the viewer's. It closes and the decision stays.
  await pressEscape();
  expect(document.querySelector('[aria-modal="true"]')).toBeNull();
  expect(closes).toBe(0);

  // Second Escape in the same instant (the person's double press): it was
  // meant for the viewer too, so the decision must stay open.
  await pressEscape();
  expect(closes).toBe(0);
});
