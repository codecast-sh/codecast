// How long an unanswered offer stays up. Slack holds the microphone from its
// "Start Huddle" preview and the shell offers once per huddle, so a huddle's
// offer has to outlast the preview.
// Run: bun test components/calls/__tests__/meetingOfferLinger.test.tsx
import { expect, test } from "bun:test";
import { renderToStaticMarkup } from "react-dom/server";
import { ConvexProvider } from "convex/react";
import { heroConvexStub } from "../../../app/(marketing)/heroFly/convexStub";
import { MeetingOfferFace } from "../MeetingOfferToast";

const drainMs = (app: string, name: string) => {
  const html = renderToStaticMarkup(
    <ConvexProvider client={heroConvexStub}>
      <MeetingOfferFace offer={{ app, name, decision: "ask", at: 1 }} onClose={() => {}} />
    </ConvexProvider>,
  );
  return Number(html.match(/animation-duration:(\d+)ms/)?.[1]);
};

test("a Slack huddle's offer outlasts the preview; other apps keep the short one", () => {
  expect(drainMs("slack", "Slack")).toBe(90_000);
  expect(drainMs("zoom", "Zoom")).toBe(15_000);
});
