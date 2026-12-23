// The only door the main bundle has to the spreadsheet preview. The reader, the
// grid and the worker load when a preview opens, never with the page.
import { lazyNamed } from "../../lib/lazyNamed";

const loadSheetPreview = () => import("./SheetPreview");
export const LazySheetPreview = lazyNamed(loadSheetPreview, "SheetPreview");
