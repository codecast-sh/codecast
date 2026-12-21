import { describe, expect, mock, test } from "bun:test";
import { thinPullRequestRow, joinPullRequestDetail } from "../../lib/detailRows";

// A pull request the team's GitHub App could not serve says so under its header, with the install press for a
// signed-in reader. The state is a scalar on the list row (`github_app_access`), so it survives the thin row and
// the detail join the page reads through, and the page paints it from the store.

let connects = 0;
const realIntegrations = { ...(await import("../../lib/integrations")) };
mock.module("../../lib/integrations", () => ({
  ...realIntegrations,
  useAppConnection: () => ({ connect: async () => { connects++; }, busy: false, error: null }),
}));

const { renderToStaticMarkup } = await import("react-dom/server");
const { PRAppAccess } = await import("./PRAppAccess");

describe("the PR page's GitHub App band", () => {
  test("a repository without the App says so and offers the install to a signed-in reader", () => {
    const html = renderToStaticMarkup(<PRAppAccess access="none" authed />);
    expect(html).toContain("The GitHub App isn&#x27;t installed on this repository");
    expect(html).toContain(">Install<");
  });

  test("an installation that cannot mint a token offers to reinstall", () => {
    const html = renderToStaticMarkup(<PRAppAccess access="failing" authed />);
    expect(html).toContain("can&#x27;t read this repository");
    expect(html).toContain(">Reinstall<");
  });

  test("a signed-out reader sees the state and no press", () => {
    const html = renderToStaticMarkup(<PRAppAccess access="none" authed={false} />);
    expect(html).toContain("isn&#x27;t installed");
    expect(html).not.toContain("<button");
  });

  test("a pull request the App serves draws nothing", () => {
    expect(renderToStaticMarkup(<PRAppAccess access={undefined} authed />)).toBe("");
  });

  test("the state rides the thin list row and the detail join", () => {
    const row = { _id: "p1", repository: "acme/app", number: 1, github_app_access: "none", files: [], commits: [], checks: [], checks_state: "none" };
    expect(thinPullRequestRow(row).github_app_access).toBe("none");
    expect(joinPullRequestDetail(thinPullRequestRow(row), undefined).github_app_access).toBe("none");
  });
});
