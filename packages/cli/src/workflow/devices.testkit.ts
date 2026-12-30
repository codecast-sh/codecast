// The person's machines, as the real Convex client reads them: config.json names a server, and `fetch` answers for it.
import * as fs from "node:fs";
import * as path from "node:path";
import { defaultConfigDir } from "../config/configDir";

const SERVER = "https://devices.test";

/** Answer the device queries with `rows`. The caller puts `globalThis.fetch` back, and has pointed CODECAST_DIR at a directory of its own. */
export function serveDevices(rows: object[]): void {
  fs.mkdirSync(defaultConfigDir(), { recursive: true });
  fs.writeFileSync(path.join(defaultConfigDir(), "config.json"), JSON.stringify({ convex_url: SERVER, auth_token: "t" }));
  const rest = globalThis.fetch;
  globalThis.fetch = (async (url: string | URL | Request, init?: RequestInit) => {
    if (!String(url).startsWith(SERVER)) return rest(url, init);
    return new Response(JSON.stringify({ status: "success", value: /listDevices/.test(String(init?.body)) ? rows : [], logLines: [] }), { status: 200 });
  }) as typeof fetch;
}
