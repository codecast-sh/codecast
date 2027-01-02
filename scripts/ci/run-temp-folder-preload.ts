// The first preload of every package's bunfig.toml: each test process gets a
// temp folder of its own, removed when it ends (run-temp-folder.ts). First,
// because other preloads and the modules they load read os.tmpdir() as they
// load. `--parallel` and `--isolate` evaluate preloads again for each file,
// with a fresh process.env, so there each file gets a folder of its own inside
// the process's, removed when the file ends.
//
// It imports nothing outside bun and node: some tests run in a tree with
// nothing installed (.codecast/quick-tests.toml).
import { afterAll } from "bun:test";
import { enterRunTempFolder } from "./run-temp-folder";

const folder = enterRunTempFolder();
afterAll(() => folder.remove(), 60_000);
