import { describe, expect, test } from "bun:test";
import { convexTest } from "convex-test";
import schema from "./schema";
import { api } from "./_generated/api";
import { hashToken } from "./apiTokens";
import { allModules } from "./testModules.testkit";
import { sanitizeDeviceDisplayName, sanitizeDeviceIcon, sanitizeDeviceIconColor } from "./deviceAppearance";

describe("sanitizeDeviceDisplayName", () => {
  test("collapses whitespace, trims, and caps at 64", () => {
    expect(sanitizeDeviceDisplayName("  Work   laptop ")).toBe("Work laptop");
    expect(sanitizeDeviceDisplayName("a".repeat(80))).toBe("a".repeat(64));
  });

  test("a blank clears", () => {
    expect(sanitizeDeviceDisplayName("")).toBeNull();
    expect(sanitizeDeviceDisplayName("   ")).toBeNull();
    expect(sanitizeDeviceDisplayName(undefined)).toBeNull();
    expect(sanitizeDeviceDisplayName(null)).toBeNull();
  });
});

describe("sanitizeDeviceIcon", () => {
  test("keeps a token and clears a blank", () => {
    expect(sanitizeDeviceIcon("Rocket")).toBe("rocket");
    expect(sanitizeDeviceIcon("")).toBeNull();
    expect(sanitizeDeviceIcon(null)).toBeNull();
  });

  test("rejects a value that is not a token", () => {
    expect(() => sanitizeDeviceIcon("nope!")).toThrow("icon");
  });
});

describe("sanitizeDeviceIconColor", () => {
  test("keeps a color token and rejects anything else", () => {
    expect(sanitizeDeviceIconColor("Cyan")).toBe("cyan");
    expect(sanitizeDeviceIconColor("")).toBeNull();
    expect(() => sanitizeDeviceIconColor("not a color")).toThrow("color");
  });
});

test("cast devices rename names the caller's own machine, clears it with a blank, and refuses anyone else's", async () => {
  const t = convexTest(schema, allModules);
  await t.run(async (ctx) => {
    for (const who of ["me", "other"]) {
      const user_id = await ctx.db.insert("users", { name: who } as any);
      await ctx.db.insert("api_tokens", { user_id, token_hash: await hashToken(`${who}-token`), name: "cli", created_at: 1, last_used_at: 1 } as any);
      await ctx.db.insert("devices", { user_id, device_id: `${who}-box`, label: "Linux - ip-10-0-0-1", platform: "linux", last_seen: 1, icon: "rocket" } as any);
    }
  });
  const rename = (device_id: string, name: string, api_token = "me-token") => t.mutation(api.deviceAppearance.renameDevice, { api_token, device_id, name });
  const row = () => t.run(async (ctx) => (await ctx.db.query("devices").collect()).find((d) => d.device_id === "me-box")!);
  expect(await rename("me-box", " Codecast  CI 4 ")).toEqual({ display_name: "Codecast CI 4" });
  expect(await row()).toMatchObject({ display_name: "Codecast CI 4", icon: "rocket" });
  expect(await rename("me-box", "")).toEqual({ display_name: null });
  expect((await row()).display_name).toBeUndefined();
  await expect(rename("other-box", "Mine")).rejects.toThrow("Unknown device");
  await expect(rename("me-box", "Mine", "wrong")).rejects.toThrow("Authentication required");
}, 30_000);
