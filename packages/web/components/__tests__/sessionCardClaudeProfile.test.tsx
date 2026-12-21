import { describe, expect, test } from "bun:test";
import { renderToStaticMarkup } from "react-dom/server";
import { ConvexProvider } from "convex/react";
import { mockInboxStore, realInboxStore } from "./mockInboxStore";
import type { InboxSession } from "../../store/inboxStore";
import { offlineConvexClient } from "../../test-helpers/offlineConvex";

// A card under a Claude provider profile draws the profile's icon and model
// name from the machine's roster row, and does it from the card's ONE store
// subscription (ct-49746): the icon and the model label mount none of their
// own, so a profiled card costs the same subscriptions as a plain one.

let reads = 0;
let stateOf: () => Record<string, any> = () => ({});
const readState = mockInboxStore(() => ({
  machineRoster: [{
    device_id: "laptop", online: true, last_seen: 1, label: "Laptop",
    claude_profiles: { hash: "a", collected_at: 1, can_launch: true, profiles: [{ id: "go", models: [{ id: "kimi-k3", name: "Kimi K3", aliases: [] }] }] },
    claude_profile_looks: { go: { name: "OpenCode Go", icon: "kimi", color: "violet" } },
    codex_profiles: { hash: "b", collected_at: 1, can_launch: true, profiles: [{ id: "work", models: [{ id: "gpt-6-astra", name: "Astra" }] }] },
    opencode_profiles: { hash: "c", collected_at: 1, can_launch: true, profiles: [{ id: "go", models: [{ id: "opencode-go/glm-5", name: "GLM Five" }] }] },
    agent_profile_looks: { codex: { work: { name: "Work login", icon: "kimi", color: "green" } }, opencode: { go: { name: "Go plan", icon: "kimi", color: "orange" } } },
  }],
  machineRosterLive: true,
  clientState: { ...(realInboxStore.useInboxStore.getState().clientState ?? {}), ui: { show_model_badge: true, show_agent_icon: true } },
}), {
  useTrackedStore: () => readState(),
  // Every store subscription a card's tree mounts goes through this one.
  useInboxStore: Object.assign((selector: (s: any) => unknown) => { reads++; return selector(stateOf()); }, realInboxStore.useInboxStore, { getState: () => stateOf() }),
});
stateOf = readState;

const { SessionCard } = await import("../inbox/SessionCard");
const client = offlineConvexClient("https://example.convex.cloud");

const base: InboxSession = {
  _id: "c1", session_id: "s1", agent_type: "claude_code", message_count: 3, updated_at: Date.now(),
  is_idle: true, has_pending: false, project_path: "/w/app", git_root: "/w/app", model: "kimi-k3", owner_device_id: "laptop",
};

function render(overrides: Partial<InboxSession>) {
  reads = 0;
  const html = renderToStaticMarkup(
    <ConvexProvider client={client}>
      <SessionCard session={{ ...base, ...overrides }} isActive={false} globalIndex={0} onSelect={() => {}} sessionLabel={null} isFavorite={false} />
    </ConvexProvider>,
  );
  return { html, reads };
}

const KIMI = "M5 4h3.2";

describe("SessionCard: a Claude profile session", () => {
  test("wears its profile's icon and shows its model's display name", () => {
    const { html } = render({ claude_profile: "go", claude_profile_model: "kimi-k3" });
    expect(html).toContain(KIMI);
    expect(html).toContain("text-sol-violet");
    expect(html).toContain("Kimi K3");
  });

  test("names only the model it shows: another id on the row gets no display name", () => {
    const { html } = render({ claude_profile: "go", claude_profile_model: "kimi-k3", model: "opus" });
    expect(html).toContain(KIMI);
    expect(html).not.toContain("Kimi K3");
  });

  test("a plain session is the Claude mark and the plain model", () => {
    const { html } = render({});
    expect(html).not.toContain(KIMI);
    expect(html).not.toContain("Kimi K3");
  });

  test("a profiled card mounts no store subscription of its own for the look", () => {
    const plain = render({});
    const profiled = render({ claude_profile: "go", claude_profile_model: "kimi-k3" });
    expect(profiled.html).toContain(KIMI);
    expect(profiled.reads).toBe(plain.reads);
  });
});

describe("SessionCard: a Codex profile session", () => {
  const codex = { agent_type: "codex", codex_profile: "work", codex_profile_model: "gpt-6-astra", model: "gpt-6-astra" };

  test("wears its profile's icon from the shared looks and shows its model's display name", () => {
    const { html } = render(codex);
    expect(html).toContain(KIMI);
    expect(html).toContain("text-sol-green");
    expect(html).toContain("Astra");
  });

  test("a Claude profile on a Codex row dresses nothing, and a plain Codex row is the Codex mark", () => {
    expect(render({ agent_type: "codex", claude_profile: "go", model: "gpt-6-astra" }).html).not.toContain(KIMI);
    expect(render({ agent_type: "codex", model: "gpt-6-astra" }).html).not.toContain("Astra");
  });

  test("mounts no store subscription of its own for the look", () => {
    const plain = render({ agent_type: "codex", model: "gpt-6-astra" });
    const profiled = render(codex);
    expect(profiled.html).toContain(KIMI);
    expect(profiled.reads).toBe(plain.reads);
  });
});

describe("SessionCard: an OpenCode profile session", () => {
  const opencode = { agent_type: "opencode", opencode_profile: "go", opencode_profile_model: "opencode-go/glm-5", model: "opencode-go/glm-5" };

  test("wears its profile's icon from the shared looks and shows its model's display name", () => {
    const { html } = render(opencode);
    expect(html).toContain(KIMI);
    expect(html).toContain("text-sol-orange");
    expect(html).toContain("GLM Five");
  });

  test("a Codex profile on an OpenCode row dresses nothing", () => {
    expect(render({ agent_type: "opencode", codex_profile: "work", model: "opencode-go/glm-5" }).html).not.toContain("text-sol-green");
    expect(render({ agent_type: "opencode", model: "opencode-go/glm-5" }).html).not.toContain("GLM Five");
  });

  test("mounts no store subscription of its own for the look", () => {
    expect(render(opencode).reads).toBe(render({ agent_type: "opencode", model: "opencode-go/glm-5" }).reads);
  });
});

describe("ClaudeProfileGlyph: mono", () => {
  test("draws in the surrounding ink, never the profile color, inside a tinted tile", async () => {
    const { ClaudeProfileGlyph } = await import("../ClaudeProfileGlyph");
    const tinted = renderToStaticMarkup(<ClaudeProfileGlyph icon="kimi" color="violet" />);
    const mono = renderToStaticMarkup(<ClaudeProfileGlyph icon="kimi" color="violet" mono />);
    expect(tinted).toContain("text-sol-violet");
    expect(mono).not.toContain("text-sol-violet");
    expect(renderToStaticMarkup(<ClaudeProfileGlyph icon="zap" color="violet" mono />)).not.toContain("text-sol-violet");
  });
});
