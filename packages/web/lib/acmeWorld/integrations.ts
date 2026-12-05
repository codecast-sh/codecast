// Acme's integrations as Settings > Integrations shows them: GitHub connected
// for the team by Alex, with acme/acme-api importing its issues into the
// Webhooks project (delegate label "agent", a session spawned on delegation);
// Slack and Linear not connected yet. Mobile's Metro reaches this file, so
// imports stay relative.

import type { AcmePart } from "./parts";
import { CODE_REPO } from "./code";
import { DAY, MIN, TEAM_ID, WORKSPACE, cid } from "./world";

const connections = (now: number) => ({
  team: { id: TEAM_ID, name: "Acme" },
  apps: [
    { id: "github", status: "connected", scope: "team", by: "Alex Rivera", by_me: true, at: now - 40 * DAY, detail: "acme (3 repositories)", health: { last_webhook_at: now - 2 * MIN } },
    { id: "slack", status: "not_connected", scope: "team" },
    { id: "linear", status: "not_connected", scope: "team" },
  ],
});

const sources = (now: number) => [
  {
    _id: cid("issuesrcacmeapi"),
    provider: "github",
    kind: "repo",
    name: CODE_REPO,
    status: "active",
    project_id: cid("projwebhooks"),
    project_name: "Webhooks",
    project_title: "Webhooks",
    delegate_label: "agent",
    auto_spawn: true,
    push_new_tasks: false,
    last_synced_at: now - 4 * MIN,
    last_webhook_at: now - 2 * MIN,
    workspace: WORKSPACE,
    team_id: TEAM_ID,
    created_at: now - 20 * DAY,
  },
];

export const INTEGRATIONS_PART: AcmePart = {
  name: "integrations",
  answers: {
    "appConnections:listConnections": () => connections(Date.now()),
    "issueSync:listSources": () => sources(Date.now()),
    "githubApp:listInstallations": () => [
      {
        _id: cid("ghinstallacme"),
        installation_id: 51_004_812,
        account_login: "acme",
        account_type: "Organization",
        repository_selection: "selected",
        repositories: ["acme-api", "web", "infra"].map((name, i) => ({ id: 801_000 + i, full_name: `acme/${name}` })),
      },
    ],
    // Settings › Phone: no phone paired yet, codecast's line live, the
    // personal agent private. A Get code press answers with a fixed code.
    "channels/linqInbound:myPhone": () => ({
      line: "+14155550000",
      handle: null,
      verified: false,
      opted_out: false,
      pairing_until: null,
      text_decisions: true,
      text_blocked: true,
      text_deploy_failed: false,
      agent_id: cid("acmeanchorconv"),
      agent_block: null,
    }),
    "dispatch:dispatch": (a) => {
      const result = a?.action === "startPhonePairing" ? { code: "482913", expires_at: Date.now() + 15 * MIN, line: "+14155550000" } : null;
      // A client that asks for write acknowledgements gets the server's envelope.
      return a?.ack_positions ? { __syncAckV1: [], __syncAckV2: [], result } : result;
    },
  },
};
