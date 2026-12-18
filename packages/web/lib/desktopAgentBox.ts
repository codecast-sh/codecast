import { bridge, isElectron } from "./desktop";

// The agent box (desktop shell: main.js "The agent box", agentBox.js). The
// shell keeps which window the box sits on; the page only ever hears its app
// and title, and Look takes no arguments, so the page cannot point the
// camera anywhere the person did not drop the box.

export type AgentBoxTarget = { app: string; title: string | null };
export type AgentBoxLook = { ok: true } | { error: "permission" | "gone" | "helper" | "busy" };

function call<T>(name: string): Promise<T | null> {
  const fn = isElectron() ? bridge("call") : undefined;
  if (!fn) return Promise.resolve(null);
  return fn<T>(`agentBox.${name}`).catch(() => null);
}

export const agentBoxTarget = () => call<AgentBoxTarget>("target");
export const agentBoxLook = () => call<AgentBoxLook>("look").then((r) => r ?? ({ error: "helper" } as const));
export const agentBoxClose = () => void call("close");
export const agentBoxOpenScreenSettings = () => void call("openScreenSettings");

/** The box was dropped somewhere: the window it now sits on, or null. */
export function onAgentBoxTarget(cb: (target: AgentBoxTarget | null) => void): () => void {
  return bridge("subscribe")?.("agentBox.target", (t) => cb((t as AgentBoxTarget | null) ?? null)) ?? (() => {});
}
