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

// Git hands a hook the place of the repository it runs for, and these win over a test's working directory. On
// 2027-01-02 a push's hook ran a test that makes a scratch repository: its config and commits went into the real one,
// and its commit landed on main in place of the change. Bun.spawn with no `env` still hands on the environment the
// process started with, so a test that writes with git that way passes `env: process.env`.
for (const key of ["GIT_DIR", "GIT_WORK_TREE", "GIT_INDEX_FILE", "GIT_COMMON_DIR", "GIT_OBJECT_DIRECTORY", "GIT_PREFIX"]) delete process.env[key];

const folder = enterRunTempFolder();
afterAll(() => folder.remove(), 60_000);
