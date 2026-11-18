import * as os from 'node:os'; import * as path from 'node:path';
import { syncOnce } from './engine';
import { convexDataSyncApi } from './convexApi';
import { readAuthConfig } from '../config/readAuthConfig';
const c = readAuthConfig(path.join(os.homedir(), '.codecast'))!;
const api = convexDataSyncApi({ convexUrl: c.convex_url!, apiToken: c.auth_token!, deviceId: 'ip-172-31-32-130' });
const t = Date.now(); const r = await syncOnce({ home: os.homedir(), stateDir: path.join(os.homedir(), '.codecast', 'data-sync'), api, log: console.log });
console.log(JSON.stringify({ ...r, secs: (Date.now() - t) / 1000 }));
