import { expect, test } from "bun:test";
import { claudeMoves } from "./blockedFix";

const NOW = Date.UTC(2026, 11, 30, 20);
const device = (id: string, week: number, extra: object = {}) => ({
  device_id: id, label: id, online: true, is_remote: false, fleet_store: true, launch_profile: "a", active_email: "a@example.com",
  profiles: [{ name: "a", email: "a@example.com", usage: { fetched_at: NOW, weekly: { percent: week, resets_at: NOW + 3_600_000 } } }],
  ...extra,
}) as any;
const codex = (id: string, owner: string, extra: object = {}) => ({ _id: id, agent_type: "codex", owner_device_id: owner, pending_api_error: true, pending_api_error_kind: "limit", ...extra }) as any;
const ids = (rows: any[]) => rows.map((r) => r._id);

test("a stopped Codex session moves to Claude only where its own machine is online, has Claude, and has room", () => {
  const devices = [device("room", 10), device("spent", 100), device("off", 10, { online: false }), device("bare", 10)];
  const machineOf = (id: string) => (id === "bare" ? { agent_clis: ["codex"], agent_clis_at: NOW } : null) as any;
  const rows = [codex("yes", "room"), codex("full", "spent"), codex("gone", "off"), codex("missing", "bare"), codex("worker", "room", { runs_in_parent: true }), codex("claude", "room", { agent_type: "claude_code" })];
  expect(ids(claudeMoves(rows, devices, machineOf, NOW))).toEqual(["yes"]);
});
