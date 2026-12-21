import { expect, mock, test } from "bun:test";
import { renderToStaticMarkup } from "react-dom/server";
import { channelBuzzOf } from "@codecast/shared/contracts";
import { mockInboxStore } from "../../__tests__/mockInboxStore";

// The start dialog's heading for a public channel's huddle (cl-278: #core
// buzzed the whole team, and Alex and Cam rang in unexplained). The names
// line must hold every name in the markup and be free to wrap: a one-line
// truncate cut it before the last names, the ones people ask about.
const team = [
  { _id: "samvit", name: "Samvit Ramadurgam" },
  { _id: "jason", name: "Jason Benn" },
  { _id: "ashot", name: "Ashot Petrosian" },
  { _id: "armen", name: "Armen Petrosian" },
  { _id: "alex", name: "Alexander Green" },
  { _id: "cam", name: "Cam" },
  { _id: "eve", email: "eve@example.com" },
];
const roster = team.map((m) => ({ ...m, roster_team: "t1" }));
mockInboxStore(() => ({ currentUser: { _id: "samvit" }, teamMembers: roster, clientState: { ui: { active_team_id: "t1" } } }));
mock.module("../../ui/dialog", () => ({
  Dialog: ({ children }: any) => <div>{children}</div>,
  DialogContent: ({ children }: any) => <div>{children}</div>,
  DialogTitle: ({ children, className }: any) => <h2 className={className}>{children}</h2>,
  DialogDescription: ({ children, className }: any) => <p className={className}>{children}</p>,
}));
const { Heading } = await import("../HuddleStartDialog");

test("a public channel's start names the whole team it buzzes, on a line that wraps", () => {
  const req = { roomKey: "channel:core", anchorTitle: "#core", ringChannel: true, channelBuzz: channelBuzzOf(undefined, undefined, team) };
  const html = renderToStaticMarkup(<Heading req={req} isPrivate={false} setPrivate={() => {}} />);
  const reach = html.match(/<span[^>]*data-huddle-reach[^>]*>([^<]*)<\/span>/)?.[1];
  expect(reach).toBe("Buzzes the whole team: Jason, Ashot, Armen, Alexander, Cam and eve");
  expect(html).toContain("#core");
  // A teammate known only by email is the email's name, as the phone says it
  // (both read lib/calls/channelBuzzNames).
  expect(html).not.toContain("@example.com");
  expect(html).not.toMatch(/truncate|whitespace-nowrap/);
});
