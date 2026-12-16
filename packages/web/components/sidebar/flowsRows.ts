// The Flows sections as rows under the sidebar's Flows row, in both the Classic and the Modern sidebar: while a Flows
// page is open (it publishes them, lib/line/flowsNav.ts), each section is a link with its one count, red when the
// count is what is wrong; elsewhere the Flows row stands alone.
import { createElement, useMemo } from "react";
import { useFlowsNav } from "../../lib/line/flowsNav";
import type { SectionRowSpec } from "./navPrimitives";

// The caller passes its pathname: a hook of its own would re-render the whole rail on every navigation.
export function useFlowsSectionRows(pathname: string | null | undefined, onMobileClose?: () => void): SectionRowSpec[] | undefined {
  const sections = useFlowsNav((st) => st.sections);
  const inFlows = pathname === "/flows" || !!pathname?.startsWith("/flows/");
  return useMemo(() => (inFlows && sections ? sections.map((sec) => ({
    id: `flows:${sec.key}`,
    name: sec.label,
    href: sec.href,
    path: sec.href,
    active: sec.active,
    trailing: sec.n != null
      ? createElement("span", { className: `mr-1.5 px-1.5 rounded-full text-mark tabular-nums ${sec.bad ? "bg-sol-red/10 text-sol-red" : "bg-sol-bg-highlight text-sol-text-muted"}`, "data-flows-count": sec.bad ? "bad" : "" }, sec.n.toLocaleString())
      : undefined,
    onSelect: () => onMobileClose?.(),
  })) : undefined), [inFlows, sections, onMobileClose]);
}
