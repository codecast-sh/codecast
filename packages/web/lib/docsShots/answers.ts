// What the docs shots' offline Convex client answers: the Acme world's shared
// answers, plus the queries web surfaces subscribe to directly rather than
// reading the store. The notifications are here and not in the shared world,
// so the phone's store shots and the docs images keep a quiet bell.
import { ACME_ANSWERS, type AcmeAnswers } from "../acmeWorld/convexStub";
import { NOTIFICATIONS } from "../acmeWorld/notifications";

export const docsAnswers = ({ quietBell }: { quietBell: boolean }): AcmeAnswers => ({
  ...ACME_ANSWERS,
  "notifications:list": () => (quietBell ? [] : NOTIFICATIONS(Date.now())),
});
