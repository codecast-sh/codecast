// The page a browser sign-in opens (daemon.ts's login and mint flows): the CLI
// hands its address to a hook that records it, and the flow's watcher opens it.
import * as fs from "fs";
import { codePasteSignInUrl } from "@codecast/shared/contracts";
import { codecastPath } from "./codecastDir.js";
import { spawn } from "./proc.js";
import { shellEscapeForSh } from "./supervision.js";

/** A $BROWSER hook: CC hands it the OAuth URL as its one argument, and the hook records it at `urlPath` instead of opening it. */
export function writeBrowserHook(name: string, urlPath: string): string {
  const hook = codecastPath(name);
  fs.writeFileSync(hook, `#!/bin/sh\nprintf '%s\\n' "$1" > ${shellEscapeForSh(urlPath)}\n`, { mode: 0o700 });
  return hook;
}

/**
 * Once the hook has recorded the sign-in URL: open it here when the person is
 * at this machine, and hand `report` the code-paste URL, which finishes on any
 * device (oauthCodePaste.ts). True once handled.
 */
export function handleSignInUrl(urlPath: string, pane: string, openHere: boolean, report: (url: string) => void): boolean {
  let url = "";
  try { url = fs.readFileSync(urlPath, "utf-8").trim(); } catch {}
  if (!url.startsWith("http")) return false;
  if (openHere) openInDefaultBrowser(url);
  report(codePasteSignInUrl(url, pane) ?? url);
  return true;
}

function openInDefaultBrowser(url: string): void {
  spawn(process.platform === "darwin" ? "open" : "xdg-open", [url], { stdio: "ignore", detached: true }).unref();
}
