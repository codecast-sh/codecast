// Preloaded before every test module (bunfig.toml). daemon.ts fixes its
// CONFIG_DIR when it first loads, and `bun test src/` loads every file into one
// process, so a file that redirects CODECAST_DIR itself is too late once any
// other file has imported the daemon: its state writes land in ~/.codecast.
// One run replaced a real conversations.json with a single test entry that way.
import { sandboxRunCodecastDir } from "./codecastDir.js";

sandboxRunCodecastDir();

// Tests share the real user manager even with a private CODECAST_DIR.
// Scope integration tests supply a unique disposable slice explicitly.
process.env.CAST_MEMORY_LIMITS = "off";
