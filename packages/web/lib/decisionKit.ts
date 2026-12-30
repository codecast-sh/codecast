// The decision page kit (docs/line/decision-kit/README.md) as this app draws
// it. A published page carries the kit inline for wherever it is read on its
// own; a decision card draws the page natively, so it runs the same script and
// stylesheet from the app, over the page's sanitized content. The page's own
// copy of the script never runs here.

export type DecisionKit = { css: string; draw: (root: ParentNode, app: string) => void };

let kit: Promise<DecisionKit> | null = null;

/** Loaded with the first page that needs it: the kit is no part of the app's first download. */
export function loadDecisionKit(): Promise<DecisionKit> {
  kit ??= Promise.all([import("../../shared/decisionKit/decision-kit.css?raw"), import("../../shared/decisionKit/decision-kit.js")]).then(
    ([css]) => ({ css: css.default, draw: (window as unknown as { decisionKit: Pick<DecisionKit, "draw"> }).decisionKit.draw }),
    (error) => { kit = null; throw error; },
  );
  return kit;
}
