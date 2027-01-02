import * as path from "node:path";
import { writeState } from "./contract.js";

// Both lifecycle suites exercise exhaustion of the default search window and its extensions.
export const DEFAULT_PORT_SLOTS = 100;

/** Reserve a slot for a workspace without creating its worktree. */
export function holdIndex(root: string, name: string, index: number, state: "creating" | "ready" = "creating") {
  writeState(root, {
    name,
    path: path.join(root, ".codecast/worktrees", name),
    branch: `codecast/${name}`,
    resourceIndex: index,
    state,
    manifest: {
      setup: { copy: [], install: [], generate: [], migrate: [], share: [] },
      ports: { web: { base: 41000, range: 100 }, api: { base: 41001, range: 100 } },
      services: {},
      env: {},
      teardown: { run: [] },
      browser: { enabled: false, headless: true, cdpPort: { base: 9222, range: 100 } },
      backend: "local",
    },
    ports: { web: 41000 + index * 100, api: 41001 + index * 100 },
    env: {},
    updatedAt: new Date().toISOString(),
  });
}
