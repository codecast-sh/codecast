// Tells the store which server's cache file to open (the store's own half is
// @codecast/web/store/cacheNamespace). Imported for its effect, first in the
// app entry: the store opens its cache file while its module evaluates, which
// is as soon as lib/cachePrincipal (the next import) pulls it in.
import { setCacheNamespace } from '@codecast/web/store/cacheNamespace';
import { BOOT_SERVER } from './serverConfig';

// A boot that could not read the keychain falls back to the build's own server
// for the connection but serves no cache (lib/cachePrincipal), so which file it
// opens decides nothing.
setCacheNamespace(BOOT_SERVER.ns);
