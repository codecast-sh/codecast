
## Typechecking

Typecheck with Bun’s native compiler (cast check). Agents typecheck with `cast check`, which uses Bun 1.5.0 or newer with its native compiler and incremental cache by default. Concurrent asks share a run on an unchanged tree. Missing or old Bun fails clearly without falling back to JavaScript. An explicit checker = "tsc" in .codecast/check.toml keeps the shared JavaScript watcher for compatibility. A repo lists its programs in that file; without one, the nearest tsconfig is checked.

Run `cast guide check` for the commands and flags. The guide ships inside the binary you run, so it always matches the `cast` that will execute them.
<!-- cast @VERSION@ -->
<!-- /codecast-check -->
