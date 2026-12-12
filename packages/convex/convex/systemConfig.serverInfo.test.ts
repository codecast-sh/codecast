// getServerInfo under convex-test: anyone can read it without signing in, it
// reports the API level constant, and it names the web origin from SITE_URL
// with trailing slashes stripped, or null when SITE_URL is unset.
import { afterEach, describe, expect, setDefaultTimeout, test } from "bun:test";
import { convexTest } from "convex-test";
import schema from "./schema";
import { api } from "./_generated/api";
import { allModules } from "./testModules.testkit";
import { SERVER_API_LEVEL, normalizeWebOrigin } from "./systemConfig";

setDefaultTimeout(120_000);

const savedSiteUrl = process.env.SITE_URL;

afterEach(() => {
  if (savedSiteUrl === undefined) delete process.env.SITE_URL;
  else process.env.SITE_URL = savedSiteUrl;
});

describe("normalizeWebOrigin", () => {
  test("strips trailing slashes and whitespace", () => {
    expect(normalizeWebOrigin("https://codecast.example.com///")).toBe("https://codecast.example.com");
    expect(normalizeWebOrigin("  https://codecast.example.com/ ")).toBe("https://codecast.example.com");
  });

  test("keeps a path prefix", () => {
    expect(normalizeWebOrigin("https://example.com/codecast/")).toBe("https://example.com/codecast");
  });

  test("is null when unset or blank", () => {
    expect(normalizeWebOrigin(undefined)).toBeNull();
    expect(normalizeWebOrigin(null)).toBeNull();
    expect(normalizeWebOrigin("")).toBeNull();
    expect(normalizeWebOrigin(" / ")).toBeNull();
  });
});

describe("getServerInfo", () => {
  test("answers without an identity and names SITE_URL as the web origin", async () => {
    process.env.SITE_URL = "https://codecast.example.com/";
    const t = convexTest(schema, allModules);
    const info = await t.query(api.systemConfig.getServerInfo, {});
    expect(info).toEqual({ apiLevel: SERVER_API_LEVEL, webOrigin: "https://codecast.example.com" });
    expect(Number.isInteger(info.apiLevel)).toBe(true);
    expect(info.apiLevel).toBeGreaterThanOrEqual(1);
  });

  test("webOrigin is null when SITE_URL is unset", async () => {
    delete process.env.SITE_URL;
    const t = convexTest(schema, allModules);
    const info = await t.query(api.systemConfig.getServerInfo, {});
    expect(info).toEqual({ apiLevel: SERVER_API_LEVEL, webOrigin: null });
  });
});
