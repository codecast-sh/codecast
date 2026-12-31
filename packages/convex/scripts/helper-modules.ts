// Prints, as a JSON array of paths under convex/, the files a push would deploy that register nothing: no query,
// mutation, action or HTTP action. entry-filter.cjs leaves them out of a push.
//
// A file counts as a helper only once it has loaded and shown no function. One that fails to load is named on stderr and
// stays in the push.
import { join } from "node:path";
import { EXIT_UNREADABLE, FUNCTIONS_DIR, listModules } from "./prod-diff";

/** Modules Convex loads by name, whatever they export. */
const LOADED_BY_NAME = /^(http|crons)\.[cm]?[jt]sx?$/;

/** Starts each line the push shows; what modules print as they load is not shown. */
const NOTE = "helper-modules: ";

type Registered = { isQuery?: boolean; isMutation?: boolean; isAction?: boolean; isHttp?: boolean; isRegistered?: boolean };

export function registersFunction(exports: Record<string, unknown>): boolean {
  return Object.values(exports).some((value) => {
    if (value === null || (typeof value !== "function" && typeof value !== "object")) return false;
    const v = value as Registered;
    return !!(v.isQuery || v.isMutation || v.isAction || v.isHttp || v.isRegistered);
  });
}

export async function helperModules(dir = FUNCTIONS_DIR): Promise<string[]> {
  const helpers: string[] = [];
  for (const rel of listModules(dir)) {
    if (LOADED_BY_NAME.test(rel)) continue;
    try {
      if (!registersFunction((await import(join(dir, rel))) as Record<string, unknown>)) helpers.push(rel);
    } catch (e) {
      console.error(`${NOTE}${rel} did not load, so it stays in the push: ${(e as Error)?.message ?? e}`);
    }
  }
  return helpers;
}

if (import.meta.main) {
  // Modules log on load; stdout is for the JSON.
  console.log = console.info = console.debug = console.warn = console.error;
  try {
    await Bun.write(Bun.stdout, JSON.stringify(await helperModules()));
    process.exit(0);
  } catch (e) {
    console.error(`${NOTE}${(e as Error)?.message ?? e}`);
    process.exit(EXIT_UNREADABLE);
  }
}
