import { expect, test } from "bun:test";
import { fetchPublicPage } from "./publicFetch";

test("a link typed as http, and an http redirect, are asked for over https", async () => {
  const asked: string[] = [];
  const page = await fetchPublicPage("http://example.com/a", {
    maxBytes: 1000, timeoutMs: 1000, accept: /text\/html/, resolve: async () => ["93.184.216.34"],
    fetch: (async (url: string) => {
      asked.push(url);
      return url.endsWith("/a") ? new Response(null, { status: 301, headers: { location: "http://www.example.com/b" } }) : new Response("hi", { headers: { "content-type": "text/html" } });
    }) as any,
  });
  expect(asked).toEqual(["https://example.com/a", "https://www.example.com/b"]);
  expect(page?.text).toBe("hi");
});
