import { expect, test } from "bun:test";
import { scopePageCss } from "./scopePageCss";

const light = (css: string) => scopePageCss(css, "light");

test("only the page's own html, body and :root are renamed, never a word inside another name", () => {
  expect(light("body{margin:0}")).toBe("page-body{margin:0}");
  expect(light(".card-body{margin:0}")).toBe(".card-body{margin:0}");
  expect(light("#html .body>p{font-family:body}")).toBe("#html .body>p{font-family:body}");
  expect(light("html>body main,.x:is(body,p){margin:0}")).toBe("page-html>page-body main,.x:is(page-body,p){margin:0}");
});

test("a dark rule on the page's root still names an element", () => {
  expect(light(':root[data-theme="dark"]{--a:1}')).toBe('.page-root[data-theme="dark"]{--a:1}');
  expect(light("html.dark .x{color:red}")).toBe("page-html.dark .x{color:red}");
});

test("the window's width is read from the page's box, in queries and units", () => {
  expect(light("@media (max-width: 44rem){.a{width:50vw}}")).toBe("@container page (max-width: 44rem){.a{width:50cqw}}");
  expect(light("@media screen and (min-width:10px) and (max-width:20px){.a{color:red}}")).toBe("@container page (min-width:10px) and (max-width:20px){.a{color:red}}");
  expect(light("@media (max-width:9px),(min-width:10px) and (max-width:20px){.a{color:red}}")).toBe("@container page (max-width:9px) or ((min-width:10px) and (max-width:20px)){.a{color:red}}");
  expect(light("@media print{.a{color:red}}")).toBe("@media print{.a{color:red}}");
  expect(light(":root{--gap:clamp(2rem,1rem + 3vw,4rem)}")).toContain("3cqw");
});

test("light and dark follow the host's theme, not the machine's", () => {
  const css = "@media (prefers-color-scheme: dark){:root{--a:1}}";
  expect(scopePageCss(css, "dark")).toBe("@container page (min-width:0px){.page-root{--a:1}}");
  expect(scopePageCss(css, "light")).toBe("@container page (max-width:-1px){.page-root{--a:1}}");
});

test("a page's font import is dropped", () => {
  expect(light('@import url("https://fonts.example/x.css");p{margin:0}')).toBe("p{margin:0}");
});
