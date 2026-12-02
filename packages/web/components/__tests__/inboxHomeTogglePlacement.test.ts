// ct-104786: the Board/Feed switch sits in a different place on each inbox
// home. Board frames it in `max-w-6xl … pt-4`, Feed in `max-w-4xl … lg:px-8
// pt-6`, so on a 1338px window it moves about 110px sideways and 4px down when
// the home flips (seen in rp-34309: Feed's switch ends at x≈967, Board's at
// x≈1078). A press aimed where the switch was on one home lands on the empty
// container of the other, and the person has to press again.
//
// jsdom lays nothing out, so this compares what decides the switch's place in
// source: for each home, every element from the scroll region
// (`data-main-scroll`) down to `<InboxHomeToggle />`, keeping the component
// names on that path and the classes that move the switch (width cap,
// centering, horizontal padding, top padding and margin, at every breakpoint).
// Both homes must agree.

import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import ts from "typescript";

const WEB = join(import.meta.dir, "..", "..");

// Classes that move the switch: its column's width and centering, the
// horizontal padding at its right edge, and the space above it.
const PLACES = /^(?:(?:sm|md|lg|xl|2xl):)?(?:max-w-\S+|mx-auto|px-\S+|pr-\S+|p-\S+|pt-\S+|py-\S+|mt-\S+|my-\S+)$/;

function attr(el: ts.JsxOpeningLikeElement, name: string): ts.JsxAttribute | undefined {
  return el.attributes.properties.find(
    (p): p is ts.JsxAttribute => ts.isJsxAttribute(p) && p.name.getText() === name,
  );
}

function classesOf(el: ts.JsxOpeningLikeElement): string[] {
  const a = attr(el, "className");
  const init = a?.initializer;
  if (!init) return [];
  let text = "";
  if (ts.isStringLiteral(init)) text = init.text;
  else if (ts.isJsxExpression(init) && init.expression) {
    const e = init.expression;
    if (ts.isStringLiteral(e) || ts.isNoSubstitutionTemplateLiteral(e)) text = e.text;
    else if (ts.isTemplateExpression(e)) text = [e.head.text, ...e.templateSpans.map((s) => s.literal.text)].join(" ");
  }
  return text.split(/\s+/).filter(Boolean);
}

/** The path from the scroll region down to the switch, as component names and placing classes. */
function placement(rel: string): string[] {
  const file = join(WEB, rel);
  const sf = ts.createSourceFile(file, readFileSync(file, "utf8"), ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX);
  let toggle: ts.Node | undefined;
  const find = (n: ts.Node) => {
    if (toggle) return;
    if ((ts.isJsxSelfClosingElement(n) || ts.isJsxOpeningElement(n)) && n.tagName.getText() === "InboxHomeToggle") toggle = n;
    else ts.forEachChild(n, find);
  };
  find(sf);
  if (!toggle) throw new Error(`${rel} renders no <InboxHomeToggle />`);

  const path: string[][] = [];
  for (let n: ts.Node | undefined = toggle.parent; n; n = n.parent) {
    if (!ts.isJsxElement(n)) continue;
    const open = n.openingElement;
    const tag = open.tagName.getText();
    const own = classesOf(open).filter((c) => PLACES.test(c)).sort();
    path.unshift([/^[A-Z]/.test(tag) ? `<${tag}>` : "", ...own].filter(Boolean));
    if (attr(open, "data-main-scroll")) break;
  }
  return path.flat();
}

describe("the Board/Feed switch sits in one place on both inbox homes", () => {
  test("Board and Feed frame the switch the same way", () => {
    const board = placement("components/FleetBoard.tsx");
    const feed = placement("app/inbox/QueuePageClient.tsx");
    expect(feed).toEqual(board);
  });
});
