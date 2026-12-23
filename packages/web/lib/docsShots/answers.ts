// What the docs shots' offline Convex client answers: the Acme world's shared
// answers, plus the queries web surfaces subscribe to directly rather than
// reading the store.
import { ACME_ANSWERS, type AcmeAnswers } from "../acmeWorld/convexStub";

export const DOCS_ANSWERS: AcmeAnswers = {
  ...ACME_ANSWERS,
  // TMP-SHOTS
  "teamDiscovery:myWorkDomain": () => ({ domain: "acme.dev", proven: new URLSearchParams(location.search).get("step") !== "proof" }),
  "teamDiscovery:teamsForMyDomain": () => {
    const step = new URLSearchParams(location.search).get("step");
    if (step === "proof") return { domain: "acme.dev", needs_proof: true, teams: [] };
    if (step === "teams") return { domain: "acme.dev", needs_proof: false, teams: [{ _id: "t1", name: "Acme", member_count: 5, request: "none" }] };
    return null;
  },
  "teamDiscovery:confirmWorkEmailCode": () => ({ proven: false, error: "That code is not right" }),
};
