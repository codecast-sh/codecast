"use client";

// The route entry for /priorities. The surface lives in components/priorities/PrioritiesPage.tsx;
// every entry point is hidden while no workspace the viewer holds has Priorities on, so the gate only meets a direct URL or a stale tab.

import PrioritiesPage from "@/components/priorities/PrioritiesPage";
import { TeamFeatureOff } from "@/components/TeamFeatureOff";
import { useAnyWorkspaceFeature } from "@/lib/teamFeatures";
import { useComposeLink } from "@/hooks/useComposeLink";
import { useTabActive } from "@/hooks/usePagePresence";

export default function Page() {
  // A milestone's New session (`?compose=…`, lib/composeLink) opens its composer here, where it was pressed.
  useComposeLink(useTabActive());
  return useAnyWorkspaceFeature("priorities") ? <PrioritiesPage /> : <TeamFeatureOff feature="priorities" />;
}
