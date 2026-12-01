// ct-104327: in the Classic palette "Workflows" (/routines) and "Flows" (/flows)
// read almost alike, so their icons are what tells them apart. Both rows
// must draw visibly different icons, as rendered by the palette's NavIcon.
import { expect, test } from "bun:test";
import { renderToStaticMarkup } from "react-dom/server";
import { NAV_PAGES } from "../navPages";
import { NavIcon } from "../../components/PaletteRows";

function drawnIcon(label: string): string {
  const page = NAV_PAGES.find((p) => p.label === label);
  if (!page) throw new Error(`no palette row named ${label}`);
  return renderToStaticMarkup(<NavIcon type={page.icon} />);
}

test("the Workflows and Flows palette rows draw different icons", () => {
  const workflows = drawnIcon("Workflows");
  const flows = drawnIcon("Flows");
  expect(workflows).not.toBe("");
  expect(flows).not.toBe("");
  expect(workflows).not.toBe(flows);
});
