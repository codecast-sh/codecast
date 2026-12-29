// Writes convex/_generated/api.d.ts from the modules under convex/, as the Convex CLI's codegen does, without asking a
// deployment:
//
//   bun packages/convex/scripts/generated-api.ts
//
// The CLI asks one only for the components an app mounts, and this app mounts none, so the list of modules is all the
// file says. A landing's backend release runs without codegen (deploy.sh) and a worktree runs no Convex command, so this
// is how a change that adds or removes a module brings the file along; generated-api.guard.test.ts fails until it does.
import { existsSync, readdirSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, join } from "node:path";
import { isEntryModule } from "./prod-diff";

export const CONVEX_DIR = join(import.meta.dir, "..", "convex");
export const API_FILE = join(CONVEX_DIR, "_generated", "api.d.ts");

/** The modules the Convex CLI pushes from `dir`, in the order it lists them. */
export function convexModules(dir = CONVEX_DIR): string[] {
  return readdirSync(dir, { recursive: true, withFileTypes: true })
    .filter((e) => e.isFile())
    .map((e) => join(e.parentPath, e.name).slice(dir.length + 1))
    .filter(isEntryModule)
    .sort();
}

/** What the installed Convex CLI writes to _generated/api.d.ts for `modules`. */
export async function generatedApi(modules = convexModules()): Promise<string> {
  // The names, the header and the comments are the CLI's own. Its package exports none of them, so they are read by
  // path; the lines between them follow codegenDynamicApiObjects there (cli/codegen_templates/component_api).
  const cli = join(dirname(createRequire(import.meta.url).resolve("convex/package.json")), "dist/esm/cli/codegen_templates");
  const { importPath, moduleIdentifier } = await import(join(cli, "api.js"));
  const { apiComment, header } = await import(join(cli, "common.js"));
  const prettier = createRequire(join(cli, "api.js"))("prettier");
  const api = (name: string, visibility: string) => `${apiComment(name, visibility)}
    export declare const ${name}: FilterApi<typeof fullApi, FunctionReference<any, "${visibility}">>;`;
  const text = [
    header("Generated `api` utility."),
    ...modules.map((m) => `import type * as ${moduleIdentifier(m)} from "../${importPath(m)}.js";`),
    `
    import type { ApiFromModules, FilterApi, FunctionReference } from "convex/server";

    declare const fullApi: ApiFromModules<{`,
    ...modules.map((m) => `"${importPath(m)}": typeof ${moduleIdentifier(m)},`),
    "}>;",
    api("api", "public"),
    api("internal", "internal"),
    "",
    "export declare const components: {};",
  ].join("\n");
  return prettier.format(text, { parser: "typescript" });
}

if (import.meta.main) {
  if (existsSync(join(CONVEX_DIR, "convex.config.ts"))) throw new Error("this app mounts components, whose types only the Convex CLI's own codegen can write");
  writeFileSync(API_FILE, await generatedApi());
}
