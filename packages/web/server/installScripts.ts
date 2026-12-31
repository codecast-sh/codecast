import type { Context, Hono } from "hono";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { isClosedPictureToken } from "@codecast/shared/contracts/closedPictures";

type Capture = (event: string, properties: Record<string, unknown>) => void;

const INSTALL_SOURCE = /^[a-z0-9-]{1,32}$/;

/** The install scripts: /install, /install.ps1 and the per-channel links /i/<source>. */
export function registerInstallScripts(app: Hono, distDir: string, capture: Capture) {
  async function serveInstallScript(c: Context, file: "install.sh" | "install.ps1", source?: string) {
    try {
      const script = await readFile(join(distDir, file), "utf-8");
      capture("install_script_downloaded", { script: file === "install.sh" ? "sh" : "ps1", ...(source ? { source } : {}) });
      c.header("Content-Type", "text/plain; charset=utf-8");
      c.header("Cache-Control", "public, max-age=3600");
      return c.text(script);
    } catch {
      return c.text("Install script not found", 404);
    }
  }

  app.get("/install", (c) => serveInstallScript(c, "install.sh"));
  app.get("/install.ps1", (c) => serveInstallScript(c, "install.ps1"));

  // Per-channel install links: `curl -fsSL codecast.sh/i/<source> | sh` serves the
  // same script as /install and records which channel handed the link out. A
  // terminal install never loads the site, so a UTM tag cannot carry the source.
  // A closed picture's page shares the prefix (/i/<32 hex characters>), and that
  // address belongs to the web app.
  app.get("/i/:source", (c, next) => {
    const source = c.req.param("source").toLowerCase();
    if (isClosedPictureToken(source)) return next();
    if (!INSTALL_SOURCE.test(source)) return c.text("Unknown install link", 404);
    return serveInstallScript(c, "install.sh", source);
  });
}
