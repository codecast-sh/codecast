import { remoteStarterCommand, starterEntries, starterRequest, startersAtHand } from "../workspace/starter.js";

/**
 * The [setup.starter] files of a checkout a move just cloned on the host, written there by the same program a local
 * acquire runs (workspace/starter.ts), from this checkout's commit or its main checkout's HEAD. A checkout that was
 * there already keeps what it has: the move says no file came along. `run` runs a command on the host.
 */
export async function hostStarters(run: (command: string) => string, localRoot: string, remotePath: string, cloned: boolean, say: (line: string) => void = (line) => console.error(`  ${line}`)): Promise<void> {
  const starters = startersAtHand([localRoot]);
  if (!Object.keys(starters).length) return;
  if (!cloned) {
    say(`no starter file came along for ${Object.keys(starters).join(", ")}: ${remotePath} was there already, and only a checkout made now gets one`);
    return;
  }
  const { HOST_PATH_EXPORT } = await import("../cloud/syncSide.js");
  const req = starterRequest(remotePath, starterEntries(localRoot, starters), false);
  const report = JSON.parse(run(remoteStarterCommand(req, HOST_PATH_EXPORT)).trim().split("\n").pop() || "{}") as { written?: string[]; replaced?: string[] };
  const made = [...(report.written ?? []), ...(report.replaced ?? [])];
  if (made.length) say(`starter files written on the host: ${made.join(", ")}`);
}
