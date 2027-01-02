import { readState } from "./contract.js";
import { withWorkspaceOperation } from "./portReservations.js";
import { isRootState } from "./rootRecord.js";
import { treeStarters, type StarterReport } from "./starter.js";

/**
 * `cast ws starter <name>`: write one existing tree's starters on purpose, replacing a link a checkout hook left at a
 * starter path (acquire, heal and deploy never do that in a tree that was ready). A regular file there stays.
 */
export async function replaceStarterLinks(repoRoot: string, name: string): Promise<StarterReport> {
  return withWorkspaceOperation(repoRoot, name, async () => {
    const state = readState(repoRoot, name);
    if (!state) throw new Error(`workspace '${name}' not found`);
    if (isRootState(repoRoot, state)) throw new Error("the main checkout never gets a starter: it keeps its own files");
    return treeStarters(state.manifest, repoRoot, state.path, name, false, state.env.CODECAST_WORKSPACE_INPUT_ROOT);
  });
}
