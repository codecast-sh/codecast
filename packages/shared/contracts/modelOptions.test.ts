import { describe, expect, it } from "bun:test";
import { modelOptionKey, findModelOption, modelFitsAgent } from "./agentClients";
import { featuredModelsFor } from "./modelRail";
import { splitJoinedModelEffort, formatCatalogModelLabel } from "./joinedModelStamp";
import { isDynamicModelKey, dynamicModelOption, featuredModelOptions, agyBaseModelIds, agyModelTakesEffort, agyEffortForModel } from "./modelOptions";

// modelOptionKey is the inverse of the launch flag: the conversation row stores
// the full model id, but the pickers, the Cmd+K menu, and — critically — the
// new-session launch path (createSessionFromStub → createSession → daemon
// --model) all key off the contract option key. A regression here silently
// launches the wrong model, so pin the round-trip and the fallbacks.
describe("modelOptionKey", () => {
  it("maps a stored claude model id back to its option key", () => {
    expect(modelOptionKey("claude-opus-4-8", "claude_code")).toBe("opus");
    expect(modelOptionKey("claude-sonnet-5", "claude_code")).toBe("sonnet");
    expect(modelOptionKey("claude-haiku-4-5-20251001", "claude_code")).toBe("haiku");
    expect(modelOptionKey("claude-fable-5", "claude_code")).toBe("fable");
  });

  it("maps the prefix-only requested form the picker stamps", () => {
    // commitModelChange stamps `claude-${optionKey}` optimistically, so the
    // create path reads e.g. "claude-opus" before the daemon echoes the full id.
    expect(modelOptionKey("claude-opus", "claude_code")).toBe("opus");
    expect(modelOptionKey("claude-sonnet", "claude_code")).toBe("sonnet");
  });

  it("returns the option key the launch flag path can resolve", () => {
    // The chain only works if the key round-trips through findModelOption to a
    // launchable cliAlias.
    const key = modelOptionKey("claude-opus-4-8", "claude_code");
    expect(findModelOption("claude_code", key)?.cliAlias).toBe("opus");
  });

  it("falls back to default for no model, unknown ids, and cross-agent mismatch", () => {
    expect(modelOptionKey(undefined, "claude_code")).toBe("default");
    expect(modelOptionKey(null, "claude_code")).toBe("default");
    expect(modelOptionKey("claude-default", "claude_code")).toBe("default");
    // A claude model id read back under the codex agent (after an agent switch on
    // a blank session) must resolve to default, not crash — createSessionFromStub
    // then drops the flag entirely.
    expect(modelOptionKey("claude-opus-4-8", "codex")).toBe("default");
  });

  it("maps codex model ids under the codex agent", () => {
    for (const model of ["gpt-6.3-astra", "gpt-6.2-sol", "gpt-6.2-astra", "gpt-6.1-terra", "gpt-6.1-sol", "gpt-6-astra", "gpt-6-sol", "gpt-6-luna", "gpt-5.6-sol", "gpt-5.6-terra", "gpt-5.6-luna"]) {
      expect(modelOptionKey(model, "codex")).toBe(model);
      expect(findModelOption("codex", model)?.cliAlias).toBe(model);
    }
  });
});

describe("modelFitsAgent", () => {
  it("rejects a leftover model from another agent after an in-place switch", () => {
    expect(modelFitsAgent("claude-fable-5", "claude_code")).toBe(true);
    expect(modelFitsAgent("claude-fable-5-1", "claude_code")).toBe(true);
    expect(modelFitsAgent("claude-fable-5", "codex")).toBe(false);
    expect(modelFitsAgent("gpt-6-astra", "codex")).toBe(true);
    expect(modelFitsAgent("gpt-6-astra", "claude_code")).toBe(false);
    // Unknown ids that don't belong to another catalog still fit (new model).
    expect(modelFitsAgent("claude-newt-6", "claude_code")).toBe(true);
    expect(modelFitsAgent(undefined, "claude_code")).toBe(false);
  });
});

// Dynamic model keys (opencode/pi): the wire key IS the `provider/model` string,
// synthesized into an option by findModelOption. This is the seam that lets the
// picker, convex dispatch validation, and the daemon launch flags all accept
// inventory-sourced models — so pin the shape gate, the synthesis, and the
// per-client gating (static clients must NOT accept these keys).
describe("dynamic model options", () => {
  it("accepts well-formed provider/model keys and rejects junk", () => {
    expect(isDynamicModelKey("anthropic/claude-sonnet-5")).toBe(true);
    expect(isDynamicModelKey("openrouter/anthropic/claude-sonnet-5")).toBe(true);
    expect(isDynamicModelKey("google-vertex/claude-sonnet-5@default")).toBe(true);
    expect(isDynamicModelKey("openrouter/meta-llama/llama-3.1-8b:free")).toBe(true);
    expect(isDynamicModelKey("sonnet")).toBe(false); // no provider
    expect(isDynamicModelKey("a/../b")).toBe(false);
    expect(isDynamicModelKey("rm -rf /")).toBe(false);
    expect(isDynamicModelKey("a/b;echo hi")).toBe(false);
    expect(isDynamicModelKey(`x/${"y".repeat(130)}`)).toBe(false);
  });

  it("synthesized options launch as their own cliAlias with a readable label", () => {
    const opt = dynamicModelOption("openrouter/anthropic/claude-sonnet-5");
    expect(opt.cliAlias).toBe("openrouter/anthropic/claude-sonnet-5");
    expect(opt.label).toBe("Claude Sonnet 5");
    expect(opt.hint).toBe("via openrouter/anthropic");
    expect(dynamicModelOption("openai/gpt-5.2").label).toBe("GPT 5.2");
    // date pins drop from the label; dash version runs join with dots
    expect(dynamicModelOption("anthropic/claude-sonnet-4-20250514").label).toBe("Claude Sonnet 4");
    expect(dynamicModelOption("anthropic/claude-haiku-4-5-20251001").label).toBe("Claude Haiku 4.5");
  });

  it("findModelOption synthesizes for dynamic clients only", () => {
    const key = "openrouter/anthropic/claude-sonnet-5";
    expect(findModelOption("opencode", key)?.cliAlias).toBe(key);
    expect(findModelOption("pi", key)?.cliAlias).toBe(key);
    // static clients: unknown keys stay unknown (no accidental pass-through)
    expect(findModelOption("claude_code", key)).toBeUndefined();
    expect(findModelOption("codex", key)).toBeUndefined();
    // malformed keys stay unknown even for dynamic clients
    expect(findModelOption("opencode", "not a model")).toBeUndefined();
  });

  it("modelOptionKey passes dynamic keys through unchanged", () => {
    const key = "openrouter/anthropic/claude-sonnet-5";
    expect(modelOptionKey(key, "opencode")).toBe(key);
    expect(modelOptionKey(key, "pi")).toBe(key);
    // a bare transcript model id still resolves against the static families
    expect(modelOptionKey("claude-sonnet-5", "opencode")).toBe("sonnet");
  });

  it("featuredModelOptions picks the best id per family from a live inventory", () => {
    const inventory = [
      "openrouter/anthropic/claude-sonnet-4.5",
      "openrouter/anthropic/claude-sonnet-5",
      "anthropic/claude-sonnet-5",
      "openrouter/anthropic/claude-opus-4.8",
      "openrouter/anthropic/claude-opus-4.8-fast",
      "openrouter/openai/gpt-5.2",
      "google/gemini-2.5-pro",
      "google-vertex/gemini-2.5-pro",
      "google-vertex/claude-sonnet-5@default",
      "anthropic/claude-haiku-4-5",
      "anthropic/claude-haiku-4-5-20251001",
    ];
    const featured = featuredModelOptions(inventory);
    const keys = featured.map((o) => o.key);
    // direct provider beats the aggregator; higher version beats lower
    expect(keys).toContain("anthropic/claude-sonnet-5");
    expect(keys).not.toContain("openrouter/anthropic/claude-sonnet-4.5");
    // variant/pinned ids (-fast, @date) never make the head
    expect(keys).toContain("openrouter/anthropic/claude-opus-4.8");
    expect(keys).not.toContain("openrouter/anthropic/claude-opus-4.8-fast");
    expect(keys).toContain("openrouter/openai/gpt-5.2");
    // equal version: the shorter id wins (google/ over google-vertex/, undated
    // over date-pinned)
    expect(keys).toContain("google/gemini-2.5-pro");
    expect(keys).not.toContain("google-vertex/gemini-2.5-pro");
    expect(keys).toContain("anthropic/claude-haiku-4-5");
    expect(keys).not.toContain("anthropic/claude-haiku-4-5-20251001");
    // every featured option is launchable through the same synthesis
    for (const o of featured) expect(o.cliAlias).toBe(o.key);
  });

  it("featuredModelOptions returns empty for an empty inventory (callers fall back)", () => {
    expect(featuredModelOptions([])).toEqual([]);
  });
});

// Antigravity lists the account's own catalog (`agy models`). Rows are one
// per model and effort; the picker takes base ids, keeps the listing's order,
// and shows curated labels where a base id is in the static list.
describe("antigravity's device model list", () => {
  const STARTER = ["gemini-3.8-flash-high", "gemini-3.8-flash-medium", "gemini-3.8-flash-low", "claude-sonnet-4-6", "claude-opus-4-6-thinking", "gpt-oss-120b-medium"];
  it("collapses effort rows to base ids and keeps lone rows whole", () => {
    expect(agyBaseModelIds(STARTER)).toEqual(["gemini-3.8-flash", "claude-sonnet-4-6", "claude-opus-4-6-thinking", "gpt-oss-120b-medium"]);
  });
  it("features the device's models in order, curated labels first", () => {
    const opts = featuredModelsFor("antigravity", agyBaseModelIds(STARTER));
    expect(opts.map((o) => o.key)).toEqual(["gemini-3.8-flash", "claude-sonnet-4-6", "claude-opus-4-6-thinking", "gpt-oss-120b-medium"]);
    expect(opts[0].label).toBe("Gemini 3.8 Flash");
    expect(opts[3].label).toBe("GPT OSS 120B Medium");
  });
  it("accepts any well-formed catalog id for antigravity only", () => {
    expect(findModelOption("antigravity", "claude-opus-4-6-thinking")?.cliAlias).toBe("claude-opus-4-6-thinking");
    expect(findModelOption("antigravity", "bad id; rm")).toBeUndefined();
    expect(findModelOption("grok", "claude-opus-4-6-thinking")).toBeUndefined();
    // A stamped model with its effort joined still maps to the curated key.
    expect(modelOptionKey("gemini-4-neon-low", "antigravity")).toBe("gemini-4-neon");
    // An open catalog never claims another agent's model.
    expect(modelFitsAgent("claude-newt-6", "claude_code")).toBe(true);
  });
  it("sends --effort only to adjustable models and clamps xhigh where unsupported", () => {
    expect(agyModelTakesEffort("gemini-4-neon")).toBe(true);
    expect(agyModelTakesEffort("gemini-4-carbon")).toBe(true);
    expect(agyModelTakesEffort("gemini-helium")).toBe(true);
    expect(agyModelTakesEffort("gemini-4-hydrogen")).toBe(true);
    expect(agyModelTakesEffort("claude-opus-5-5")).toBe(true);
    expect(agyModelTakesEffort("claude-sonnet-5-5")).toBe(true);
    expect(agyModelTakesEffort(undefined)).toBe(true);
    expect(agyModelTakesEffort("gemini-pro-orchestrator-neon")).toBe(false);
    expect(agyModelTakesEffort("gemini-pro-orchestrator")).toBe(false);
    expect(agyModelTakesEffort("claude-sonnet-4-6")).toBe(false);
    expect(agyModelTakesEffort("claude-opus-4-6-thinking")).toBe(false);
    expect(agyModelTakesEffort("gpt-oss-120b-medium")).toBe(false);

    expect(agyEffortForModel("gemini-4-neon", "xhigh")).toBe("xhigh");
    expect(agyEffortForModel("gemini-helium", "xhigh")).toBe("xhigh");
    expect(agyEffortForModel("gemini-4-hydrogen", "xhigh")).toBe("xhigh");
    expect(agyEffortForModel("gemini-4-carbon", "xhigh")).toBe("high");
    expect(agyEffortForModel("claude-opus-5-5", "xhigh")).toBe("high");
    expect(agyEffortForModel("claude-sonnet-5-5", "high")).toBe("high");
    expect(agyEffortForModel("gemini-pro-orchestrator-neon", "high")).toBeUndefined();
    expect(agyEffortForModel("gemini-pro-orchestrator", "medium")).toBeUndefined();
    expect(agyEffortForModel("claude-sonnet-4-6", "high")).toBeUndefined();
    // Without an explicit --model, agy checks --effort against settings.json's saved model.
    expect(agyEffortForModel(undefined, "xhigh")).toBe("high");
    expect(agyEffortForModel(undefined, "xhigh", "Gemini Neon (High)")).toBe("xhigh");
    expect(agyEffortForModel(undefined, "xhigh", "Gemini Carbon (Medium)")).toBe("high");
    expect(agyEffortForModel(undefined, "xhigh", "Claude Opus 5.5 (Medium)")).toBe("high");
    expect(agyEffortForModel(undefined, "high", "Orchestrator (Neon)")).toBeUndefined();
    expect(agyEffortForModel(undefined, "high", "Orchestrator (Carbon)")).toBeUndefined();
  });
  it("resolves modern Antigravity models including Claude 5.5, Helium, and Orchestrator", () => {
    expect(modelOptionKey("gemini-helium-xhigh", "antigravity")).toBe("gemini-helium");
    expect(modelOptionKey("claude-opus-5-5-high", "antigravity")).toBe("claude-opus-5-5");
    expect(modelOptionKey("claude-sonnet-5-5-medium", "antigravity")).toBe("claude-sonnet-5-5");
    expect(modelOptionKey("gemini-pro-orchestrator-neon", "antigravity")).toBe("gemini-pro-orchestrator-neon");
    expect(modelOptionKey("gemini-pro-orchestrator", "antigravity")).toBe("gemini-pro-orchestrator");
    expect(splitJoinedModelEffort("antigravity", "gemini-helium-xhigh")).toEqual({
      model: "gemini-helium",
      effort: "xhigh",
      label: "Gemini Helium",
    });
    expect(splitJoinedModelEffort("antigravity", "gemini-pro-orchestrator-neon")).toBeNull();
    expect(formatCatalogModelLabel("gemini-pro-orchestrator-neon", "antigravity")).toBe("Orchestrator (Neon)");
    expect(formatCatalogModelLabel("gemini-pro-orchestrator", "antigravity")).toBe("Orchestrator (Carbon)");
  });
  it("splits joined model+effort stamps and formats catalog labels without touching other agents", () => {
    expect(splitJoinedModelEffort("antigravity", "gemini-4-neon-xhigh")).toEqual({
      model: "gemini-4-neon",
      effort: "xhigh",
      label: "Gemini 4 Neon",
    });
    expect(splitJoinedModelEffort("antigravity", "gemini-4-carbon-medium")).toEqual({
      model: "gemini-4-carbon",
      effort: "medium",
      label: "Gemini 4 Carbon",
    });
    expect(splitJoinedModelEffort("antigravity", "claude-opus-5-5-high")).toEqual({
      model: "claude-opus-5-5",
      effort: "high",
      label: "Claude Opus 5.5",
    });
    expect(splitJoinedModelEffort("antigravity", "gpt-oss-120b-medium")).toBeNull();
    expect(splitJoinedModelEffort("claude_code", "claude-opus-4-8")).toBeNull();
    expect(splitJoinedModelEffort("opencode", "openrouter/anthropic/claude-sonnet-5")).toBeNull();

    expect(formatCatalogModelLabel("gemini-4-carbon-medium", "antigravity")).toBe("Gemini 4 Carbon");
    expect(formatCatalogModelLabel("gemini-4-carbon", "antigravity")).toBe("Gemini 4 Carbon");
    expect(formatCatalogModelLabel("gemini-4-neon-xhigh")).toBe("Gemini 4 Neon");
    expect(formatCatalogModelLabel("claude-opus-4-8", "claude_code")).toBeNull();
    expect(formatCatalogModelLabel("unknown-mystery-id", "antigravity")).toBeNull();
  });
});
