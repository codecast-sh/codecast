// Docs shots mode (./flag): runs before the app boots. Signs the window in as
// the Acme world's Alex Rivera (./signIn), with the theme from the address.
// Persistence is off in this mode (store/idbCache.ts), so nothing is read from
// or written to IndexedDB, and every write the app dispatches lands on the
// stub, which resolves it without a network.
//
//   ?shots-theme=dark      Fjord dark (default: Verdigris light), Modern style
//   ?shots-bell=quiet      no notifications, as the docs images show the top bar

import { docsAnswers } from "./answers";
import { signInToAcme } from "./signIn";

const params = new URLSearchParams(location.search);
await signInToAcme(docsAnswers({ quietBell: params.get("shots-bell") === "quiet" }), { theme: params.get("shots-theme") === "dark" ? "dark" : "light" });
