import type { Command } from "commander";
import type { CloudHost } from "../browser/cloudHost.js";
import { fmt, icons } from "../colors.js";

/** `cast hosts grow`: what the server asks the managing computer to run when a pool needs another machine (cloud/grow.ts). */
export function registerHostGrowCommand(hosts: Command, deps: { pick: (id: string) => CloudHost; die: (message: string) => never }): void {
  hosts
    .command("grow <id>", { hidden: true })
    .description("Add one machine like this one to a pool and ready it for a repository (the server asks for it: convex lib/poolGrowth.ts)")
    .requiredOption("--team <id>", "The pool's team")
    .requiredOption("--pool <name>", "The pool")
    .requiredOption("--repo <origin>", "The repository the machine must be able to ship")
    .option("--finish-only", "Only finish a machine an earlier try left half ready")
    .action(async (id: string, o: { team: string; pool: string; repo: string; finishOnly?: boolean }) => {
      try {
        const { withAutoscaleLock } = await import("../cloud/autoscale.js");
        const { growPoolHere } = await import("../cloud/grow.js");
        const { client, api, token } = await (await import("../remote/cli.js")).convexClient();
        const host = await withAutoscaleLock(() => growPoolHere(
          { like: deps.pick(id), pool: { team: o.team, name: o.pool }, repository: o.repo, finishOnly: o.finishOnly },
          (m) => console.log(fmt.muted(`  ${m}`)),
          {
            rows: () => client.query(api.devices.listDevices, { api_token: token }),
            file: async (device_id, pool) => { await client.mutation(api.cloud.setRoutingPool, { api_token: token, device_id, pool }); },
          },
        ));
        console.log(`${fmt.success(icons.check)} ${host.id} is in ${o.pool}`);
      } catch (err) {
        deps.die((err as Error).message);
      }
    });
}
