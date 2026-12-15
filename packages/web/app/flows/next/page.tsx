"use client";
// Design prototype route (ct-111979, throwaway): the redesigned Flows page over a snapshot of Union's data.
import { AuthGuard } from "../../../components/AuthGuard";
import { FlowsNext } from "../../../components/line/next/FlowsNext";
import { STUB } from "../../../lib/line/pathModel.stub";

export default function FlowsNextRoute() {
  return (
    <AuthGuard>
      <FlowsNext model={STUB} />
    </AuthGuard>
  );
}
