import { describe, expect, test } from "bun:test";
import { addressMarkupPictures } from "./pagePictures";

const PIC = `_pic/${"a".repeat(32)}.png`;
const keyed = (html: string) => addressMarkupPictures(html, "https://p.test/", "k=1").replaceAll(PIC, "P");

describe("addressMarkupPictures", () => {
  test("tags, scripts and styles get the key, words do not", () => {
    expect(keyed(`${PIC}<a href="${PIC}">${PIC}</a>`)).toBe(`https://p.test/P<a href="https://p.test/P?k=1">https://p.test/P</a>`);
    expect(keyed(`<img alt="a > b" src='${PIC}'>`)).toContain("P?k=1");
    expect(keyed(`<img data-x=it's src=${PIC}><p>${PIC}</p>`)).toBe(`<img data-x=it's src=https://p.test/P?k=1><p>https://p.test/P</p>`);
    expect(keyed(`<SCRIPT>if (a < b) x("<p>" + "${PIC}")</SCRIPT>${PIC}`)).toBe(`<SCRIPT>if (a < b) x("<p>" + "https://p.test/P?k=1")</SCRIPT>https://p.test/P`);
    expect(keyed(`<style>a{background:url(${PIC})}</style>`)).toContain("P?k=1");
    expect(keyed(`1 < 2 ${PIC}`)).toBe("1 < 2 https://p.test/P");
  });

  test("markup nothing closes is kept whole", () => {
    for (const html of [`<!-- ${PIC}`, `<!-- a --><p>${PIC}`, `<script>"${PIC}"`, `<a href="${PIC}`, `<a href=${PIC}`, "<a", "<!--"]) {
      expect(keyed(html).replaceAll("https://p.test/", "").replaceAll("?k=1", "")).toBe(html.replaceAll(PIC, "P"));
    }
  });

  test("a large page is read in one pass", () => {
    const start = performance.now();
    keyed(`${'<a href="x">it\'s</a>'.repeat(200_000)}<img src="${PIC}">`);
    keyed("<!--".repeat(200_000) + PIC);
    expect(performance.now() - start).toBeLessThan(5_000);
  });
});
