import { describe, expect, test } from "bun:test";
import { convexSiteOf } from "./convexSite";

describe("convexSiteOf", () => {
  test("a raw *.convex.cloud deployment serves HTTP actions on *.convex.site", () => {
    expect(convexSiteOf("https://happy-otter-123.convex.cloud")).toBe("https://happy-otter-123.convex.site");
    expect(convexSiteOf("https://happy-otter-123.convex.cloud/")).toBe("https://happy-otter-123.convex.site");
    expect(convexSiteOf(" HTTPS://Happy-Otter-123.Convex.Cloud/api ")).toBe("https://happy-otter-123.convex.site");
    expect(convexSiteOf("https://a.b.convex.cloud:8443")).toBe("https://a.b.convex.site:8443");
  });

  test("any other origin is already where its HTTP actions are", () => {
    for (const url of ["https://convex.codecast.sh", "https://convex.selfhost.example", "http://127.0.0.1:3210", "https://happy-otter-123.convex.site"]) {
      expect(convexSiteOf(url)).toBe(new URL(url).origin);
    }
    expect(convexSiteOf("https://convex.selfhost.example/some/path")).toBe("https://convex.selfhost.example");
  });

  test("only a hostname that ends in .convex.cloud is mapped", () => {
    expect(convexSiteOf("https://acme.cloudfront.net")).toBe("https://acme.cloudfront.net");
    expect(convexSiteOf("https://convex.cloud.acme.io")).toBe("https://convex.cloud.acme.io");
    expect(convexSiteOf("https://evil.example/x.convex.cloud")).toBe("https://evil.example");
    expect(convexSiteOf("https://x.convex.cloud@evil.example")).toBe("https://evil.example");
    expect(convexSiteOf("https://convex.cloud")).toBe("https://convex.cloud");
  });

  test("anything that is not an http(s) URL has no site", () => {
    for (const url of ["", "convex.cloud", "x.convex.cloud", "not a url", "ws://x.convex.cloud", "ftp://x.convex.cloud"]) {
      expect(convexSiteOf(url)).toBeNull();
    }
  });
});
