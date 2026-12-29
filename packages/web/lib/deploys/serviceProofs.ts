// What proves each service's version, by `repository#target` (status.ts serviceProof): the Deploys page has the targets,
// the rows that say where a change is live only their names.
import { createContext } from "react";
import type { ServiceProof } from "./status";

export const ServiceProofs = createContext<ReadonlyMap<string, ServiceProof>>(new Map());
