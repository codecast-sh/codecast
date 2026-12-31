import { describe, expect, it } from "bun:test";
import { SyncService } from "./syncService.js";

// resolveAgentDefinition answers null only when the definition is gone. A failed read throws, because what a run may do
// (a read-only mode) lives in the definition and no guess stands in for it.
const serviceWith = (query: () => Promise<unknown>, apiToken: string | null = "token") =>
  Object.assign(Object.create(SyncService.prototype), { apiToken, client: { query } }) as SyncService;

describe("resolveAgentDefinition", () => {
  it("returns the definition, and null when it no longer exists", async () => {
    expect(await serviceWith(async () => ({ name: "auditor", mode: "propose" })).resolveAgentDefinition("auditor")).toEqual({ name: "auditor", mode: "propose" });
    expect(await serviceWith(async () => null).resolveAgentDefinition("auditor")).toBeNull();
  });

  it("throws when the read fails or there is no sign-in, and never answers null for it", async () => {
    await expect(serviceWith(async () => { throw new Error("offline"); }).resolveAgentDefinition("auditor")).rejects.toThrow("offline");
    await expect(serviceWith(async () => null, null).resolveAgentDefinition("auditor")).rejects.toThrow("not signed in");
  });
});
