"use client";
// Design prototype route (ct-111979, throwaway): the redesigned Flows page over a snapshot of Union's data.
import { AuthGuard } from "../../../components/AuthGuard";
import { FlowsNext } from "../../../components/line/next/FlowsNext";
import { useSearchParams } from "next/navigation";
import { UNION_FIXTURE } from "../../../lib/line/pathModel.fixture";
import { withState } from "./states";
import { tidy } from "./tidy";

export default function FlowsNextRoute() {
  const state = useSearchParams()?.get("state") ?? null;
  return (
    <AuthGuard>
      <FlowsNext model={withState(tidy(UNION_FIXTURE), state)} />
    </AuthGuard>
  );
}
