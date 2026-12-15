"use client";
// Design prototype route (ct-111979, throwaway): the redesigned Flows page over a snapshot of Union's data.
import { AuthGuard } from "../../../components/AuthGuard";
import { FlowsNext } from "../../../components/line/next/FlowsNext";
import { useSearchParams } from "next/navigation";
import { STUB } from "../../../lib/line/pathModel.stub";
import { withState } from "./states";

export default function FlowsNextRoute() {
  const state = useSearchParams()?.get("state") ?? null;
  return (
    <AuthGuard>
      <FlowsNext model={withState(STUB, state)} />
    </AuthGuard>
  );
}
