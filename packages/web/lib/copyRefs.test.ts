import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { JSDOM } from "jsdom";
import { closeDomWindow } from "../test-helpers/domGlobals";
import { cloneWithRefs, pillCopyRef } from "./copyRefs";

let dom: JSDOM;
beforeAll(() => {
  dom = new JSDOM("<!doctype html><body></body>");
  (globalThis as any).window = dom.window;
  (globalThis as any).document = dom.window.document;
});
afterAll(() => closeDomWindow(dom));

function mount(html: string): HTMLElement {
  document.body.innerHTML = `<div id="root">${html}</div>`;
  return document.getElementById("root")!;
}

function rangeOver(node: Node, start?: [Node, number], end?: [Node, number]): Range {
  const r = document.createRange();
  r.selectNodeContents(node);
  if (start) r.setStart(...start);
  if (end) r.setEnd(...end);
  return r;
}

const MSG_URL = "https://codecast.sh/conversation/jx7f7zva7zntrk5vxxctattf4x8k2vhz#msg-k178ws39re0gh58b0g5qfh7kxx8k3ptf";

describe("cloneWithRefs", () => {
  test("a message chip in a selection copies as its link, not its lead line", () => {
    const root = mount(`<p>see <a data-copy-ref="${MSG_URL}"><span>let's test this flow: what if cam pasted in this?</span></a> now</p>`);
    expect(cloneWithRefs(rangeOver(root))!.textContent).toBe(`see ${MSG_URL} now`);
  });

  test("a task pill copies as its short id", () => {
    const root = mount(`<p>Filed under <a data-copy-ref="ct-4102">Fix the auth race</a>.</p>`);
    expect(cloneWithRefs(rangeOver(root))!.textContent).toBe("Filed under ct-4102.");
  });

  test("a selection that cuts through a chip still copies the whole reference", () => {
    const root = mount(`<p>before <a data-copy-ref="ct-1">Long title</a> after</p>`);
    const label = root.querySelector("a")!.firstChild!;
    const r = rangeOver(root, [root.querySelector("p")!.firstChild!, 2], [label, 4]);
    expect(cloneWithRefs(r)!.textContent).toBe("fore ct-1");
  });

  test("a pill inside a card goes with the card", () => {
    const root = mount(`<div data-copy-ref="${MSG_URL}"><p>body <a data-copy-ref="ct-9">a task</a></p></div><p>tail</p>`);
    expect(cloneWithRefs(rangeOver(root))!.textContent).toBe(`${MSG_URL}tail`);
  });

  test("the whole of one chip selected copies its reference", () => {
    const root = mount(`<a data-copy-ref="ct-7">Some title</a>`);
    expect(cloneWithRefs(rangeOver(root.querySelector("a")!))!.textContent).toBe("ct-7");
  });

  test("a passage picked inside a card stays the words picked", () => {
    const root = mount(`<div data-copy-ref="${MSG_URL}"><p>first sentence. second sentence.</p></div>`);
    const text = root.querySelector("p")!.firstChild!;
    expect(cloneWithRefs(rangeOver(text, [text, 0], [text, 15]))).toBeNull();
  });

  test("a passage inside a card still copies the pills in it as their references", () => {
    const root = mount(`<div data-copy-ref="${MSG_URL}"><p>see <a data-copy-ref="ct-9">a task</a> and more</p></div>`);
    const p = root.querySelector("p")!;
    const r = rangeOver(p, [p.firstChild!, 0], [p.lastChild!, 4]);
    expect(cloneWithRefs(r)!.textContent).toBe("see ct-9 and");
  });

  test("a selection with no chip leaves the browser's copy alone", () => {
    const root = mount(`<p>plain words</p>`);
    expect(cloneWithRefs(rangeOver(root))).toBeNull();
  });
});

describe("pillCopyRef: what each reference shape copies as", () => {
  test("a part of an object keeps the part", () => {
    expect(pillCopyRef("rp-3@1:23", "replay", "rp-3")).toBe("rp-3@1:23");
    expect(pillCopyRef("cl-42:15-25", "call", "cl-42")).toBe("cl-42:15-25");
    expect(pillCopyRef("op-9#2", "proposal", "op-9")).toBe("op-9#2");
  });

  test("a doc keeps its doc: prefix", () => {
    const id = "k17abcdefghijklmnopqrstuvwxyz012";
    expect(pillCopyRef(id, "doc")).toBe(`doc:${id}`);
    expect(pillCopyRef(`doc:${id}`, "doc")).toBe(`doc:${id}`);
  });

  test("a pull request with no short id copies as written", () => {
    expect(pillCopyRef("codecast-sh/codecast#435", "pr")).toBe("codecast-sh/codecast#435");
  });

  test("a session named by its long id copies as written; by short id, as itself", () => {
    expect(pillCopyRef("jx7f7zva7zntrk5vxxctattf4x8k2vhz", "session", "jx7f7zv")).toBe("jx7f7zva7zntrk5vxxctattf4x8k2vhz");
    expect(pillCopyRef("jx7f7zv", "session", "jx7f7zv")).toBe("jx7f7zv");
  });

  test("a GitHub run number copies as the deploy it carried", () => {
    expect(pillCopyRef("44822506482", "deploy", "dp-12")).toBe("dp-12");
  });

  test("a task copies as its short id", () => {
    expect(pillCopyRef("ct-4102", "task", "ct-4102")).toBe("ct-4102");
  });
});
