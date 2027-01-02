"use client";

// The route entry for /changes/<chg-N>: one code change's own page (components/changes/ChangeObjectPage.tsx), open to
// whoever may read the change, with no feature flag.

import { useParams } from "next/navigation";
import { AuthGuard } from "../../../components/AuthGuard";
import ChangeObjectPage from "../../../components/changes/ChangeObjectPage";
import { DashboardLayout } from "../../../components/DashboardLayout";

export default function Page() {
  const id = String(useParams()?.id ?? "");
  return <AuthGuard><DashboardLayout><ChangeObjectPage key={id} id={id} /></DashboardLayout></AuthGuard>;
}
