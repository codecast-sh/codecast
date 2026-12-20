import { expect, test } from "bun:test";
import { gateRouted } from "../runReport";

const gate_choices = [
  { key: "R", label: "[R] Revise" },
  { key: "S", label: "[S] Ship" },
  { key: "D", label: "[D] Drop" },
];

// A routed card's answer names its edge by key; its option's words ("Ship the teammate list…") may say otherwise.
test("the edge an answer took is the mirror entry its key names", () => {
  expect(gateRouted({ gate_choices, gate_response: "R" })?.label).toBe("[R] Revise");
  expect(gateRouted({ gate_choices, gate_response: "S: watch the first week" })?.label).toBe("[S] Ship");
  expect(gateRouted({ gate_choices, gate_response: "can you explain this plainly?" })).toBeUndefined();
});

// A person's own words reach the run behind the server's lead (gateReply.ts) and route nowhere, whatever letter they open with.
test("a person's own words take no edge", () => {
  expect(gateRouted({ gate_choices, gate_response: "(in their own words) Ship it once the copy reads right" })).toBeUndefined();
  expect(gateRouted({ gate_choices, gate_response: "(in their own words) R is wrong here" })).toBeUndefined();
});
