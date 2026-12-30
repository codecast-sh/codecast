/**
 * The host side of clearing the provider key store: the file goes, unless the
 * machine's never-touch list (cast ws hold) holds it, by the receiver's own
 * reading of that list. Prints `held` when it stays. Without a list nothing is
 * held and no python3 is needed; with a list, it also stays when python3 is missing or fails.
 */

import { HELPERS } from "./renewOnly.py.js";

const CLEAR = `${HELPERS}
store = os.path.join(CODECAST, "provider-keys.json")
if os.path.lexists(store):
    if held(store):
        out("held")
    else:
        os.unlink(store)
`;

const quoted = `'${CLEAR.replace(/'/g, `'\\''`)}'`;

export const CLEAR_KEYS = `if [ ! -e ~/.codecast/host-trees.json ]; then rm -f ~/.codecast/provider-keys.json; else python3 -c ${quoted} 2>/dev/null || echo held; fi`;
