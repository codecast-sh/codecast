// Which transcript's deadline the running code is under. On its own because the
// CLI loads it on every start (syncService.ts) and needs none of the rest.
import { AsyncLocalStorage } from 'node:async_hooks';
import type { IngestDeadline } from './ingestDeadline.js';

export const transcriptDeadline = new AsyncLocalStorage<IngestDeadline>();
export const currentTranscriptDeadline = (): IngestDeadline | undefined => {
  const deadline = transcriptDeadline.getStore();
  return deadline && !deadline.disposed ? deadline : undefined;
};
