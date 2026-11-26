import { it } from "bun:test";
import { readFileSync } from "node:fs";
import { installDom } from "./dom";
installDom();
const { mount, installHarness, recordCommands } = await import("./harness");
installHarness();
const { parseVimrc } = await import("../parse");
const { applyVimConfig } = await import("../apply");
const apply = (c: string) => applyVimConfig(parseVimrc([{ path: "/home/me/v", content: c }], { platform: "mac" }));
it("dbg", () => {
  const r = apply("let mapleader = ','\nnoremap <D-k> <C-W>k\nnnoremap <a-up> 5<c-w>-\n");
  console.log(JSON.stringify(r.report?.directives?.map((d: any) => [d.status, d.detail]) ?? Object.keys(r)));
  const calls = recordCommands(["focus.up", "split.resize"]);
  const e = mount("one\ntwo\n");
  e.keys("<M-k>");
  console.log(JSON.stringify(calls), e.doc);
  e.keys("<A-Up>");
  console.log(JSON.stringify(calls), e.doc);
});
