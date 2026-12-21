// What allowing GitHub access starts, as the review's data (ConsequentialSwitch
// SwitchLedger): sign-in asked for the basic profile only, and this is the one
// press that hands codecast `repo read:org`. A file of its own with no
// component in it, so the wording is tested without a browser.
import type { GithubNeed } from "@codecast/shared/contracts/githubScopes";
import type { SwitchLedger } from "./ConsequentialSwitch";

export function githubConnectLedger(r: { login?: string | null; need: GithubNeed }): SwitchLedger {
  return {
    name: r.need === "read:org" ? "Organization access" : "Repository access",
    subject: r.login ? `@${r.login}` : "GitHub",
    shift: ["Profile only", "Repos and orgs"],
    figures: [],
    rows: [
      { k: "Repositories", v: "Read and write, public and private", tone: "warn" },
      { k: "Organizations", v: "Read membership" },
      { k: "Sign-in", v: "Unchanged" },
      { k: "Undo", v: "Disconnect, or revoke on GitHub" },
    ],
    confirm: "Continue to GitHub",
    keep: "Not now",
  };
}
