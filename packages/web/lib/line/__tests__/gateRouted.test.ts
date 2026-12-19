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
