// One writer of servers.json, run as its own process by reload.test.ts so the
// lock between processes is tested for real: `add <name>` is `cast server add`,
// `team <name> <team>` is what a lane's heartbeat does when the server names the
// team. Takes the codecast dir from argv, never from the environment's home.

import { runAdd } from "../command.js";
import { updateStoredServer } from "../store.js";

const [dir, verb, name, value] = process.argv.slice(2);
if (verb === "add") {
  runAdd(name, `https://${name}.convex.cloud`, {}, { configDir: () => dir, defaultServer: () => ({ url: "https://me.example", locked: false }), cwd: () => "/", log: () => {}, login: () => { throw new Error("no sign-in here"); }, readStdin: () => "" });
} else if (verb === "team") {
  if (!updateStoredServer(name, { team_id: value }, dir, "https://me.example")) process.exit(3);
} else {
  process.exit(2);
}
