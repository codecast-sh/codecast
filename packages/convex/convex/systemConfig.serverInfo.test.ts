// getServerInfo under convex-test: anyone can read it without signing in, it
// reports the API level constant, and it names the web origin from SITE_URL
// with trailing slashes stripped, or null when SITE_URL is unset. It also names
// the stamp this deployment puts on its pushes and calls, by the same function
// they use (serverStamp), so a phone can match on it.
import { afterEach, describe, expect, setDefaultTimeout, test } from "bun:test";
import { convexTest } from "convex-test";
import schema from "./schema";
import { api } from "./_generated/api";
import { allModules } from "./testModules.testkit";
import { SERVER_API_LEVEL, normalizeWebOrigin } from "./systemConfig";
import { serverStamp } from "./lib/expoPushMessage";

setDefaultTimeout(120_000);

const savedSiteUrl = process.env.SITE_URL;
const savedOrigin = process.env.CONVEX_CLOUD_ORIGIN;
const savedCloudUrl = process.env.CONVEX_CLOUD_URL;

afterEach(() => {
  if (savedSiteUrl === undefined) delete process.env.SITE_URL;
  else process.env.SITE_URL = savedSiteUrl;
  if (savedOrigin === undefined) delete process.env.CONVEX_CLOUD_ORIGIN;
  else process.env.CONVEX_CLOUD_ORIGIN = savedOrigin;
  if (savedCloudUrl === undefined) delete process.env.CONVEX_CLOUD_URL;
  else process.env.CONVEX_CLOUD_URL = savedCloudUrl;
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
    delete process.env.CONVEX_CLOUD_ORIGIN;
    delete process.env.CONVEX_CLOUD_URL;
    const t = convexTest(schema, allModules);
    const info = await t.query(api.systemConfig.getServerInfo, {});
    expect(info).toEqual({ apiLevel: SERVER_API_LEVEL, webOrigin: "https://codecast.example.com", serverStamp: null });
    expect(Number.isInteger(info.apiLevel)).toBe(true);
    expect(info.apiLevel).toBeGreaterThanOrEqual(1);
  });

  test("webOrigin is null when SITE_URL is unset", async () => {
    delete process.env.SITE_URL;
    delete process.env.CONVEX_CLOUD_ORIGIN;
    delete process.env.CONVEX_CLOUD_URL;
    const t = convexTest(schema, allModules);
    const info = await t.query(api.systemConfig.getServerInfo, {});
    expect(info).toEqual({ apiLevel: SERVER_API_LEVEL, webOrigin: null, serverStamp: null });
  });

  test("names the stamp its pushes carry, which is not the address a person types", async () => {
    // Behind a proxy the typed address is the proxy's, the stamp the deployment's own.
    process.env.CONVEX_CLOUD_ORIGIN = "https://internal.example.net:3210";
    const t = convexTest(schema, allModules);
    const info = await t.query(api.systemConfig.getServerInfo, {});
    expect(info.serverStamp).toBe(serverStamp({ CONVEX_CLOUD_ORIGIN: "https://internal.example.net:3210" }));
    expect(info.serverStamp).toBe("internal.example.net:3210");
  });
});
