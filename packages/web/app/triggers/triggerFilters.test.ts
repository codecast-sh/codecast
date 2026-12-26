import { expect, test } from "bun:test";
import { EMPTY_FILTERS, matchesFilters } from "./triggerFilters";

const only = (agent: string) => ({ ...EMPTY_FILTERS, agent });

test("the agent filter matches any local client by its name", () => {
  expect(matchesFilters({ agent_type: "opencode", schedule_type: "once" }, only("opencode"))).toBe(true);
  expect(matchesFilters({ agent_type: "opencode", schedule_type: "once" }, only("claude"))).toBe(false);
  expect(matchesFilters({ agent_type: "codex", schedule_type: "once" }, only("codex"))).toBe(true);
});

test("an unset or aliased claude trigger is a claude trigger", () => {
  expect(matchesFilters({ schedule_type: "once" }, only("claude"))).toBe(true);
  expect(matchesFilters({ agent_type: "claude_code", schedule_type: "once" }, only("claude"))).toBe(true);
});
