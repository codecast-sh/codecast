/** A small publishable flow: one station between start and exit. */
export function flowSourceTexts(slug: string, goal: string) {
  return {
    name: slug, slug, goal,
    source: `digraph "${slug}" { graph [kind="segment", goal="${goal}"]; start [shape=Mdiamond]; exit [shape=Msquare]; start -> exit }`,
    nodes: [{ id: "start", label: "start", shape: "Mdiamond", type: "start" }, { id: "exit", label: "exit", shape: "Msquare", type: "exit" }] as any[],
    edges: [{ from: "start", to: "exit" }] as any[],
  };
}
