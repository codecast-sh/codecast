// What the join confirm says the box commits as: the server's rule, with the GitHub id the noreply address needs.
import { expect, test } from "bun:test";
import { commitsAs } from "../../../lib/teamMachines";

test("an account that hides its address commits under its id and login, which links the commit to it", () => {
  expect(commitsAs({ name: "Mia Cole", github_username: "miacole", github_id: "4242", email: "mia.cole@example.dev", hide_email: true })).toBe("Mia Cole <4242+miacole@users.noreply.github.com>");
  expect(commitsAs({ name: "Mia Cole", github_username: "miacole", email: "mia.cole@example.dev", hide_email: true })).toBe("Mia Cole <miacole@users.noreply.github.com>");
});
