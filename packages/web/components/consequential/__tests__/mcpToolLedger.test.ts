import assert from "node:assert/strict";
import { test } from "bun:test";
import { mcpRemoveLedger, mcpToolLedger } from "../mcpToolLedger";
import { assertGlance } from "./glance";

test("the review of a shared MCP tool reads at a glance, and the server's claim is a claim", () => {
  const plain = mcpToolLedger({ tool: "delete_resource_group", host: "mcp.example.com" });
  const readOnly = mcpToolLedger({ tool: "list_groups", host: "mcp.example.com", readOnlyHint: true });
  const changed = mcpToolLedger({ tool: "list_groups", host: "mcp.example.com", readOnlyHint: true, wasChanged: true });
  for (const l of [plain, readOnly, changed]) assertGlance(l);
  assert.equal(plain.rows.find((r) => r.k === "Server says")?.v, "Nothing about it");
  assert.equal(readOnly.rows.find((r) => r.k === "Server says")?.v, "Read only");
  assert.equal(changed.rows.find((r) => r.k === "Before")?.tone, "warn");
  assert.equal(plain.rows.some((r) => r.k === "Before"), false);
  assert.equal(plain.confirm, "Turn on");
});

test("the review says a change is noticed by a refresh, not that the tool watches itself", () => {
  const l = mcpToolLedger({ tool: "list_groups", host: "mcp.example.com" });
  assert.equal(l.rows.find((r) => r.k === "If changed")?.v, "Off at next refresh");
  assert.equal(l.rows.some((r) => /itself/i.test(r.v)), false);
});

test("a tool whose definition is not read yet cannot be confirmed", () => {
  const l = mcpToolLedger({ tool: "list_groups", host: "mcp.example.com", blocked: "Loading" });
  assertGlance(l);
  assert.equal(l.blocked, "Loading");
  assert.equal(mcpToolLedger({ tool: "a", host: "h" }).blocked, undefined);
});

test("removing a server names its key and asks for its name", () => {
  const l = mcpRemoveLedger({ name: "azure", host: "mcp.example.com", hasKey: true, toolsOn: 2 });
  assertGlance(l);
  assert.equal(l.typed?.expect, "azure");
  assert.equal(l.rows.find((r) => r.k === "Key")?.v, "Deleted with it");
  assert.equal(mcpRemoveLedger({ name: "azure", host: "h", hasKey: false, toolsOn: 0 }).rows.find((r) => r.k === "Key")?.v, "None held");
  assert.equal(l.blocked, undefined);
  const early = mcpRemoveLedger({ name: "azure", host: "h", hasKey: true, toolsOn: 0, blocked: "Loading" });
  assertGlance(early);
  assert.equal(early.blocked, "Loading");
});
