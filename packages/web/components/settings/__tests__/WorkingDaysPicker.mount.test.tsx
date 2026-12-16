import { replaceGlobals } from "../../../test-helpers/globals";
import { closeDomWindow } from "../../../test-helpers/domGlobals";
import { afterAll, expect, test } from "bun:test";
import { JSDOM } from "jsdom";
import React, { act } from "react";
import { createRoot } from "react-dom/client";
import { WorkingDaysPicker } from "../WorkingDaysPicker";

const dom = new JSDOM("<!doctype html><html><body></body></html>", { url: "https://app.test/" });
const restoreGlobals = replaceGlobals({ window: dom.window, document: dom.window.document, navigator: dom.window.navigator, IS_REACT_ACT_ENVIRONMENT: true });
afterAll(() => {
  closeDomWindow(dom);
  restoreGlobals();
});

function mount(el: React.ReactElement) {
  const host = document.createElement("div");
  document.body.appendChild(host);
  const root = createRoot(host);
  act(() => root.render(el));
  const day = (label: string) => host.querySelector(`button[aria-label="${label}"]`) as HTMLButtonElement;
  return { host, day, unmount: () => act(() => root.unmount()) };
}

test("every day lit when unset; turning one off writes the other six", () => {
  const got: Array<number[] | null> = [];
  const m = mount(<WorkingDaysPicker days={undefined} name="Jason" editable onChange={(d) => got.push(d)} />);
  expect([...m.host.querySelectorAll("button")].every((b) => b.getAttribute("aria-pressed") === "true")).toBe(true);
  act(() => m.day("Wednesday").click());
  expect(got).toEqual([[0, 1, 2, 4, 5, 6]]);
  m.unmount();
});

test("Mon and Tue: the rest are off, the last day cannot be turned off, all seven back reads as every day", () => {
  const got: Array<number[] | null> = [];
  const m = mount(<WorkingDaysPicker days={[1, 2]} name="Jason" editable onChange={(d) => got.push(d)} />);
  expect(m.day("Monday").getAttribute("aria-pressed")).toBe("true");
  expect(m.day("Wednesday").getAttribute("aria-pressed")).toBe("false");
  expect(m.host.querySelector("[role=group]")!.getAttribute("aria-label")).toBe("Jason works Mon, Tue");
  act(() => m.day("Wednesday").click());
  expect(got.at(-1)).toEqual([1, 2, 3]);
  m.unmount();
  const solo = mount(<WorkingDaysPicker days={[1]} name="Jason" editable onChange={(d) => got.push(d)} />);
  act(() => solo.day("Monday").click());
  expect(got).toHaveLength(1);
  solo.unmount();
  const six = mount(<WorkingDaysPicker days={[1, 2, 3, 4, 5, 6]} name="Jason" editable onChange={(d) => got.push(d)} />);
  act(() => six.day("Sunday").click());
  expect(got.at(-1)).toBeNull();
  six.unmount();
});

test("read-only for someone who may not change it", () => {
  const m = mount(<WorkingDaysPicker days={[1, 2]} name="Jason" editable={false} onChange={() => { throw new Error("changed"); }} />);
  expect(m.day("Monday").disabled).toBe(true);
  m.unmount();
});
