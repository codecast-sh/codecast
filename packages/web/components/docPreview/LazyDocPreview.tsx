// The only door the main bundle has to the document preview. The reader, the
// page and the worker load when a preview opens, never with the page.
import { lazyNamed } from "../../lib/lazyNamed";

const loadDocPreview = () => import("./DocPreview");
export const LazyDocPreview = lazyNamed(loadDocPreview, "DocPreview");
