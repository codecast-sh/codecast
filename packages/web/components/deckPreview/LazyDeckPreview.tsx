// The only door the main bundle has to the presentation preview. The reader, the page and the worker load when
// a preview opens, never with the page.
import { lazyNamed } from "../../lib/lazyNamed";

const loadDeckPreview = () => import("./DeckPreview");
export const LazyDeckPreview = lazyNamed(loadDeckPreview, "DeckPreview");
