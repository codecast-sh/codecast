// ct-105679: "Open beside" on a conversation image either puts the picture in
// a pane beside the conversation or says why not and lets the caller show it
// in the lightbox. It never does nothing, and it never swaps the conversation
// itself for the image.

import { afterAll, beforeEach, expect, mock, test } from "bun:test";

const opened: unknown[] = [];
let room = true;
// Spread from the real module and handed back in afterAll: a module mock is
// process-wide and would otherwise outlive this file.
const realStage = { ...(await import("../stage")) };
afterAll(() => { mock.module("../stage", () => realStage); });
mock.module("../stage", () => ({
  ...realStage,
  stageHasRoom: () => room,
  openBrowserPane: (source: unknown) => { opened.push(source); return true; },
}));

const { openImageBeside, imageBesideUrl } = await import("../imageBeside");

beforeEach(() => { opened.length = 0; room = true; });

test("with room on the stage, the image opens in a browser pane beside", () => {
  expect(openImageBeside("https://files.example.com/shot.png")).toBe(true);
  expect(opened).toEqual([{ kind: "url", url: "https://files.example.com/shot.png" }]);
});

test("with no room, it opens no pane and tells the caller to show it in place", () => {
  room = false;
  expect(openImageBeside("https://files.example.com/shot.png")).toBe(false);
  expect(opened).toEqual([]);
});

test("a picture with no web address cannot ride a pane and falls back", () => {
  expect(imageBesideUrl("data:image/png;base64,iVBORw0KGgo=")).toBeNull();
  expect(imageBesideUrl("blob:http://localhost/abc")).toBeNull();
  expect(openImageBeside("data:image/png;base64,iVBORw0KGgo=")).toBe(false);
  expect(opened).toEqual([]);
});
