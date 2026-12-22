import type { Command } from "commander";
import { hostState, readHosts, writeHosts, type HostState } from "../browser/cloudHost.js";
import { fmt, icons } from "../colors.js";
import { removeCheckHost } from "./adopt.js";
import { hostProvider } from "./providers/registry.js";

const OK = fmt.success(icons.check);

/** `cast hosts rm`: forget a registered host, or one Check found for itself. Either way Check does not add it again. */
export function registerHostRmCommand(hosts: Command, die: (message: string, hint?: string) => never, removeCheck: typeof removeCheckHost = removeCheckHost): void {
  hosts
    .command("rm <id>")
    .description("Forget a host — the registry entry only (and a Devbox's generated ssh files), the instance is untouched")
    .option("--force", "Remove it even while it is awake")
    .action(async (id: string, o: { force?: boolean }) => {
      const rows = readHosts();
      const h = rows.find((r) => r.id === id);
      if (h && !o.force) {
        let state: HostState | null = null;
        try { state = hostState(h).state; } catch { /* unreadable: let the removal through */ }
        if (state === "running") {
          die(
            `${id} is awake — removing it now would leave it running and billing with nothing tracking it`,
            "put it to sleep first (`cast hosts sleep`), or pass --force",
          );
        }
      }
      if (h) writeHosts(rows.filter((r) => r.id !== id));
      const check = removeCheck(id, !!h);
      if (!check) die(`no host ${id} is registered`, "`cast hosts ls` to see what is");
      if (h) {
        const note = hostProvider(h).forget?.(h);
        console.log(`${OK} forgot ${id} — the machine itself still exists; delete it at the provider if you meant that`);
        if (note) console.log(fmt.muted(`  ${note}`));
      } else {
        console.log(`${OK} no more typechecks go to ${id}, and Check will not add it again`);
      }
      if (check.keyOut) console.log(fmt.muted("  this machine's key is off it"));
      if (check.keyOut === false) console.log(fmt.muted(`  it did not answer, so this machine's key is still on it; run \`cast hosts rm ${id}\` again when it is up`));
    });
}
