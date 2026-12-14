import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";

// DAEMON-COMMAND CONTROLS GATE GUARD (ct-111050, eg-6358).
//
// The permission-mode switch (Shift+Tab, the mode pill, the bypass button) and
// Escape send daemon commands, which the server accepts only from the people
// commandsSession names: the session's runner (user_id) or its second-party
// owner (owner_user_id) (requireSessionCommandTarget, convex/daemonCommandUtils.ts).
// The composer's isOwner (talk/send rights: a seat's or anchor panel's
// seedOwnership, or is_own) is wider, so gating these controls on it lets a
// viewer the server refuses press them, and the press lands as a
// "Not authorized" server error. The controls gate on viewerCommandsSession,
// the client twin of commandsSession, either at the call site or in the hook.
const read = (rel: string) => readFileSync(join(import.meta.dir, "..", rel), "utf-8");

/** The text of the first call `name(...)`, parentheses balanced. */
function callText(src: string, name: string): string {
  const start = src.indexOf(`${name}(`);
  if (start < 0) return "";
  let depth = 0;
  for (let i = start + name.length; i < src.length; i++) {
    if (src[i] === "(") depth++;
    else if (src[i] === ")" && --depth === 0) return src.slice(start, i + 1);
  }
  return src.slice(start);
}

/** The expression a call passes for `key` (`key: expr` or shorthand `key`). */
function argFor(call: string, key: string): string | null {
  const m = call.match(new RegExp(`\\b${key}\\s*:\\s*([^,}]+)`));
  if (m) return m[1].trim();
  return new RegExp(`[{,]\\s*${key}\\s*[,}]`).test(call) ? key : null;
}

/** Whether an expression, followed through `const x = ...` aliases in the
 *  file, is gated on viewerCommandsSession. */
function gatedOnCommandRule(src: string, expr: string, seen = new Set<string>()): boolean {
  if (expr.includes("viewerCommandsSession(")) return true;
  for (const id of expr.match(/[A-Za-z_$][\w$]*/g) ?? []) {
    if (seen.has(id)) continue;
    seen.add(id);
    const def = src.match(new RegExp(`const\\s+${id}\\s*=\\s*([^;]+);`));
    if (def && gatedOnCommandRule(src, def[1], seen)) return true;
  }
  return false;
}

const hookSrc = {
  usePermissionModeSwitch: read("../hooks/usePermissionModeSwitch.ts"),
  useSessionEscape: read("../hooks/useSessionComposerControls.ts"),
};
const hookGates = (hook: keyof typeof hookSrc) => {
  const src = hookSrc[hook];
  const body = src.slice(src.indexOf(`export function ${hook}(`));
  return body.slice(0, body.indexOf("\nexport ", 1) >>> 0).includes("viewerCommandsSession(");
};

describe("permission-mode switch and Escape gate on the server's command rule", () => {
  const cases: Array<[string, "usePermissionModeSwitch" | "useSessionEscape", string]> = [
    ["ConversationView.tsx", "usePermissionModeSwitch", "effectiveIsOwner"],
    ["ConversationView.tsx", "useSessionEscape", "isOwner"],
    ["conversation/SessionInlineThread.tsx", "usePermissionModeSwitch", "effectiveIsOwner"],
    ["conversation/SessionInlineThread.tsx", "useSessionEscape", "isOwner"],
  ];
  for (const [rel, hook, key] of cases) {
    test(`${rel}: ${hook} is gated on viewerCommandsSession`, () => {
      if (hookGates(hook)) return;
      const src = read(rel);
      const call = callText(src, hook);
      expect(call, `${rel} calls ${hook}`).not.toBe("");
      const arg = argFor(call, key);
      expect(arg, `${rel} passes ${key} to ${hook}`).not.toBeNull();
      expect(
        gatedOnCommandRule(src, arg!),
        `${rel} gates ${hook} on \`${arg}\`, which is not derived from viewerCommandsSession`,
      ).toBe(true);
    });
  }
});
