import { expect, test } from "bun:test";
import { pageKeeps } from "./pageEdge";

test("a page that depends on its own address is not kept", () => {
  for (const code of ["location.href='/a'", "new URL(location)", "const {hash} = location", "`${location}`", "location['hash']", "document.URL", "document.baseURI", "history.pushState({}, '', '?a')", "addEventListener('hashchange', f)"])
    expect([code, pageKeeps(`<p>x</p><script type="module">${code}</script>`)]).toEqual([code, false]);
  for (const s of ['<base href="/x">', "<style>h2:target{color:red}</style>", `<button onclick="location='/a'">a</button>`]) expect([s, pageKeeps(s)]).toEqual([s, false]);
});

test("prose, section links and relative files are fine", () => {
  for (const s of ["<p>Our location: Paris. The history is long.</p><script>let a=1</script>", "<script>var up = location.ancestorOrigins && location.ancestorOrigins[0];</script>", '<a href="#two">Two</a><img src="a.png">'])
    expect([s, pageKeeps(s)]).toEqual([s, true]);
});
