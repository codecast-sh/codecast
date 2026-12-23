import { readAuthConfig, defaultConfigDir } from "./config/readAuthConfig.js"; const readConfig = () => readAuthConfig(defaultConfigDir());
import { daemonRunGraph } from "./workflow/daemonGraph.js";
import { deviceId } from "./remote/device.js";
const cfg: any = readConfig(); const site = cfg.convex_url.replace(".cloud", ".site");
const post = async (r: string, b: any) => (await fetch(site + r, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ api_token: cfg.auth_token, ...b }) })).json() as any;
for (const t of ["ct-113201", "ct-110960", "ct-113232"]) {
  const l = await post("/cli/workflow-runs/list", { task_id: t, limit: 5, slim: true });
  const r = l.runs?.find((x: any) => x.current_node_id === "land__card__decide");
  const { run, workflow: wf } = await post("/cli/workflow-runs/get", { run_id: r._id });
  const show = (g: any) => g && { n: g.nodes.size, hasStep: g.nodes.has("land__card__decide"), takes: g.takes, owner: g.machine_owner, label: g.label, name: g.name };
  console.log(t, "runs", l.runs.map((x: any) => x.status), "origin", wf.origin, "me", deviceId(), "wfnodes", wf.nodes?.length, "lib", !!wf.library, "keys", Object.keys(wf).join());
  console.log(" source head:", String(wf.source).slice(0, 420).replace(/\n/g, " | "));
  console.log(" as here  :", show(daemonRunGraph(run, wf, run.project_path, deviceId(), true).graph));
  console.log(" elsewhere:", show(daemonRunGraph(run, wf, run.project_path, "other-device", true).graph));
}
