// /routines: the workflows page.
import { lazy } from "../../lib/lazyNamed";

const WorkflowsPage = lazy(() => import("./page"));

export default function RoutinesEntry() {
  return <WorkflowsPage />;
}
