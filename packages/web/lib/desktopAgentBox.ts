import { bridge, isElectron } from "./desktop";

// The agent box (desktop shell: main.js "The agent box", agentBox.js). The
// shell keeps which window the box sits on; the page only ever hears its app
// and title, and Look takes no arguments, so the page cannot point the
// camera anywhere the person did not drop the box.

export type AgentBoxTarget = { app: string; title: string | null };
export type AgentBoxGrant = "screen" | "accessibility";
export type AgentBoxLook = { ok: true } | { error: "permission"; grant: AgentBoxGrant } | { error: "locked" | "gone" | "helper" | "busy" | "changed" };

function call<T>(name: string, ...args: unknown[]): Promise<T | null> {
  const fn = isElectron() ? bridge("call") : undefined;
  if (!fn) return Promise.resolve(null);
  return fn<T>(`agentBox.${name}`, ...args).catch(() => null);
}

export const agentBoxTarget = () => call<AgentBoxTarget>("target");
export const agentBoxLook = () => call<AgentBoxLook>("look").then((r) => r ?? ({ error: "helper" } as const));
export const agentBoxClose = () => void call("close");
/** The system settings pane for the grant Look found missing. */
export const agentBoxOpenGrant = (grant: AgentBoxGrant) => void call("openGrant", grant);

/** The box was dropped somewhere: the window it now sits on, or null. */
export function onAgentBoxTarget(cb: (target: AgentBoxTarget | null) => void): () => void {
  return bridge("subscribe")?.("agentBox.target", (t) => cb((t as AgentBoxTarget | null) ?? null)) ?? (() => {});
}
