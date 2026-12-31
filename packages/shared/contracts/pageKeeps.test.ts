import { expect, test } from "bun:test";
import { pageKeeps } from "./pageEdge";

test("a page that depends on its own address is not kept", () => {
  for (const s of ['<base href="/x">', "location.href='/a'", "location = '/a'", "new URLSearchParams(window.location.search)", "document.URL", "history.pushState({}, '', '?a')", "const l = window.location;", "location.hash = 'two'", "addEventListener('hashchange', f)", "h2:target{color:red}"])
    expect([s, pageKeeps(s)]).toEqual([s, false]);
});

test("prose, section links and relative files are fine", () => {
  for (const s of ["<p>Our location: Paris. The location is new.</p>", '<a href="#two">Two</a><img src="a.png">', "if (location == x) {}"])
    expect([s, pageKeeps(s)]).toEqual([s, true]);
});
