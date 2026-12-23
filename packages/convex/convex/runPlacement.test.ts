import { describe, expect, test } from "bun:test";
import { placeNamedRun, unfitFor } from "./runPlacement";

const NOW = 1_800_000_000_000;
const box = { user_id: "me", device_id: "box", label: "Linux B", last_seen: NOW, cli_version: "1.1.657", git_plane: [{ root: "/src/codecast", origin: "https://github.com/codecast-sh/codecast" }] };
const ctx = (devices: any[]) => ({ db: { query: () => ({ withIndex: (_: string, f: any) => { let id: any; f({ eq: (_k: string, v: any) => { id = v; } }); return { collect: async () => devices.filter((d) => d.user_id === id) }; } }) } });
const ask = (devices: any[], over: Record<string, unknown> = {}) =>
  placeNamedRun(ctx(devices), "me" as any, { target: "box", asker: "laptop", origin: "git@github.com:codecast-sh/codecast.git", needs: ["claude", "codex"], lineRun: false, flow: "change", now: NOW, ...over });

describe("placeNamedRun", () => {
  test("answers the machine's checkout, or why the machine takes no part of the run", async () => {
    expect(await ask([box])).toMatchObject({ device: "box", project_path: "/src/codecast" });
    expect(await ask([{ ...box, git_plane: [] }])).toEqual({ refusal: expect.stringContaining("no checkout of github.com/codecast-sh/codecast") });
    expect(await ask([{ ...box, user_id: "teammate" }])).toEqual({ refusal: expect.stringContaining("not one of your machines") });
  });

  test("a machine held from line runs refuses a line run and takes any other", async () => {
    const held = { ...box, line_hold: { why: "disk work" } };
    expect(await ask([held], { lineRun: true })).toEqual({ refusal: expect.stringContaining("is held from line runs (disk work)") });
    expect(await ask([held])).toMatchObject({ device: "box" });
    expect(unfitFor(box, { needs: [], lineRun: true, flow: "line", now: NOW })).toBeNull();
  });
});

// A machine reports its main checkouts whether or not a session works there (ct-117714), so a role's folder can sit in a
// worktree only its main checkout answers for.
test("a line run for a folder in an unreported worktree goes to the same folder of the slot, not into its worktrees", async () => {
  const { findLinePool } = await import("./lib/linePlacement");
  const host = { ...box, line_slots: [{ root: "/slot/codecast", origin: "github.com/codecast-sh/codecast", runs: 2 }] };
  const db = { query: (table: string) => ({ withIndex: () => ({ collect: async () => (table === "devices" ? [host] : []) }) }) };
  const pool = (project_path: string) => findLinePool({ db } as any, { runner: "me", project_path, now: NOW } as any);
  expect(await pool("/src/codecast/.codecast/worktrees/w1/packages/web")).toMatchObject({ subpath: "packages/web", slots: [{ root: "/slot/codecast" }] });
  expect(await pool("/src/codecast/packages/web")).toMatchObject({ subpath: "packages/web" });
});
