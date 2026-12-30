// The Convex client in store shots mode (./flag): the Acme world's offline
// stub (@codecast/web/lib/acmeWorld/convexStub), shared with the web docs shots,
// with the phone's code changes (./changes) beside it.
import { ACME_ANSWERS, createAcmeConvex } from "@codecast/web/lib/acmeWorld/convexStub";
import { CHANGE_ANSWERS } from "./changes";

export const storeShotsConvex = createAcmeConvex({ ...ACME_ANSWERS, ...CHANGE_ANSWERS });
