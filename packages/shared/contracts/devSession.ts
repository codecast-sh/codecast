// How a dev server hands a signed-out dev origin its session. Three sides meet
// here: the server (packages/web/plugins/devSignIn), the app it serves
// (packages/web/lib/devSignIn) and the CLI that opens the page
// (packages/cli/src/browser/devSignIn). A leaf with no imports, so the Vite
// config, the app and the CLI can all load it.

export const DEV_SESSION_PATH = "/__cast/dev-session";

/** Carries the server's secret, made anew each run. */
export const DEV_SESSION_HEADER = "x-cast-dev-session";

/** The page's sign-in function while it is signed out or holds the dev server's own session, null when it takes none. */
export const DEV_SIGN_IN_GLOBAL = "__castDevSignIn";

/** The file, readable by its owner alone, where the server on `port` leaves its secret. */
export const devSessionFile = (codecastDir: string, port: number): string => `${codecastDir}/dev-session/${port}.json`;

export type DevSessionRecord = { pid: number; secret: string };
