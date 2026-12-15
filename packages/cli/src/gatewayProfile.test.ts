import { describe, expect, test } from "bun:test";
import * as fs from "fs";
import * as os from "os";
import * as path from "path";
import { classifyGateway, readProfileBaseUrl } from "./gatewayProfile";

describe("classifyGateway", () => {
  test("recognizes the two gateways by exact host and path prefix", () => {
    expect(classifyGateway("https://opencode.ai/zen/go")).toBe("opencode-go");
    expect(classifyGateway("https://opencode.ai/zen/go/v1")).toBe("opencode-go");
    expect(classifyGateway("https://api.kimi.com/coding/")).toBe("kimi");
    expect(classifyGateway("https://api.kimi.com/coding/v1")).toBe("kimi");
  });

  test("everything else is not a gateway this reader knows", () => {
    for (const url of [
      "https://opencode.ai/zen/v1", // pay-as-you-go Zen has no windows
      "https://opencode.ai/zen/gopher",
      "http://opencode.ai/zen/go", // never plain http
      "https://opencode.ai.evil.example/zen/go",
      "https://evil.example/zen/go?u=https://opencode.ai/zen/go",
      "https://api.kimi.com.evil.example/coding",
      "https://api.kimi.com/other",
      "https://user:pw@api.kimi.com/coding",
      "https://api.anthropic.com",
      "not a url",
      "",
    ]) expect(classifyGateway(url), url).toBeNull();
    expect(classifyGateway(undefined)).toBeNull();
  });
});

describe("readProfileBaseUrl", () => {
  const dirWith = (settings: unknown): string => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "gateway-profile-"));
    fs.writeFileSync(path.join(dir, "settings.json"), typeof settings === "string" ? settings : JSON.stringify(settings));
    return dir;
  };

  test("returns the endpoint and nothing else from the profile's settings", () => {
    const dir = dirWith({ env: { ANTHROPIC_BASE_URL: " https://opencode.ai/zen/go ", ANTHROPIC_AUTH_TOKEN: "sk-profile-token-9999", ANTHROPIC_API_KEY: "sk-other-9999" } });
    const got = readProfileBaseUrl(dir);
    expect(got).toBe("https://opencode.ai/zen/go");
    expect(JSON.stringify(got)).not.toContain("sk-");
    fs.rmSync(dir, { recursive: true, force: true });
  });

  test("a missing, unreadable or env-less settings file gives undefined", () => {
    expect(readProfileBaseUrl("/nonexistent/profile/dir")).toBeUndefined();
    for (const s of ["{nope", { env: null }, { env: { ANTHROPIC_BASE_URL: 7 } }, {}]) {
      const dir = dirWith(s);
      expect(readProfileBaseUrl(dir)).toBeUndefined();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});
