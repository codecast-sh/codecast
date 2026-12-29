import { createContext } from "react";

/**
 * Links that draw but go nowhere: an anchor with no href. The homepage's hero
 * renders real app views as a film, whose link clicks its sandbox already
 * cancels; without an href its sidebar and pills also stop listing the signed-in
 * app's routes (/threads, /vault, /pr/acme/…) as the homepage's links to crawlers.
 * The link shim (src/compat/next-link.tsx) reads it, so a link into the app
 * that a film can show goes through the shim, never a raw anchor.
 */
export const InertLinks = createContext(false);
