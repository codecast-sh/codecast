// What mountSurface does with a surface that cannot settle: it fails with the surface's own error, at once.
import { expect, test } from "bun:test";
import { lazy, Suspense } from "react";
import { installDom } from "./missingBackend";

const { mountSurface } = installDom("https://app.test/");

test("a surface that crashes outside every boundary fails the mount with its own error, not a timeout", async () => {
  function Broken(): never { throw new Error("boom"); }
  const started = Date.now();
  await expect(mountSurface(<Broken />)).rejects.toThrow("boom");
  expect(Date.now() - started).toBeLessThan(30_000);
});

test("two lazy components loading at once both paint before the mount returns", async () => {
  const later = (text: string) => lazy(async () => { await new Promise((r) => setTimeout(r, 30)); return { default: () => <b>{text}</b> }; });
  const One = later("one"), Two = later("two");
  const page = await mountSurface(<><Suspense fallback="wait"><One /></Suspense><Suspense fallback="wait"><Two /></Suspense></>);
  expect(page.text()).toBe("onetwo");
  await page.unmount();
});
