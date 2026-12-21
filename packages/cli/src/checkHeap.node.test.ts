import { describe, expect, test } from "bun:test";
import { installNodeWords, isNoNode, nodeDirs, noNodeLine, pathWithNode } from "./checkHeap.js";
import { installCommandFor } from "./proc.js";

// A Ship run's Check on a Mac whose daemon ran with a bare PATH: every watcher died with "env: node: No such file or
// directory" though Homebrew's node was installed (2026-12-21).
describe("the node a tsc watcher runs on", () => {
  const home = "/Users/a";
  const has = (...nodes: string[]) => (p: string) => nodes.includes(p);

  test("a PATH that already holds node is left as it is", () => {
    expect(pathWithNode("/usr/bin:/opt/homebrew/bin", { home, isFile: has("/opt/homebrew/bin/node", "/usr/local/bin/node") })).toEqual({ path: "/usr/bin:/opt/homebrew/bin", found: true });
  });

  test("a bare PATH gets the first common install folder that holds node", () => {
    expect(pathWithNode("/usr/bin:/bin", { home, isFile: has("/opt/homebrew/bin/node") })).toEqual({ path: "/usr/bin:/bin:/opt/homebrew/bin", found: true });
    expect(pathWithNode("/usr/bin:/bin", { home, isFile: has("/Users/a/.volta/bin/node") }).path).toBe("/usr/bin:/bin:/Users/a/.volta/bin");
  });

  test("nvm's newest version is tried first", () => {
    const readdir = () => ["v18.20.1", "v22.3.0", "v20.11.0", "system"];
    expect(nodeDirs(home, readdir).filter((d) => d.includes(".nvm"))).toEqual([
      "/Users/a/.nvm/versions/node/v22.3.0/bin",
      "/Users/a/.nvm/versions/node/v20.11.0/bin",
      "/Users/a/.nvm/versions/node/v18.20.1/bin",
    ]);
    expect(pathWithNode("/usr/bin", { home, readdir, isFile: has("/Users/a/.nvm/versions/node/v20.11.0/bin/node", "/Users/a/.nvm/versions/node/v22.3.0/bin/node") }).path).toBe("/usr/bin:/Users/a/.nvm/versions/node/v22.3.0/bin");
  });

  test("no node anywhere: PATH unchanged, and tsc's own words are read as that", () => {
    expect(pathWithNode("/usr/bin:/bin", { home, isFile: () => false, readdir: () => [] })).toEqual({ path: "/usr/bin:/bin", found: false });
    expect(isNoNode(["tsc exited (code 127); its last lines:", "env: node: No such file or directory"])).toBe(true);
    expect(isNoNode(["env: ‘node’: No such file or directory"])).toBe(true);
    expect(isNoNode(["error TS2307: Cannot find module 'node'"])).toBe(false);
    expect(noNodeLine()).toMatch(/^tsc did not start: no node to run it/);
  });

  test("the install words are this machine's own: Homebrew's node, a Linux package manager's nodejs, else plain words", () => {
    // No brew on a Linux check host, where `cast check --elsewhere` also starts watchers.
    const cmd = installCommandFor(process.platform === "darwin" ? "node" : "nodejs");
    expect(installNodeWords()).toBe(cmd ? `install Node (\`${cmd}\`)` : "install Node");
    if (process.platform !== "darwin") expect(installNodeWords()).not.toContain("brew");
    expect(noNodeLine()).toContain(`${installNodeWords().slice(1)}, then ask again`);
  });
});
