import { UsageError } from '@platform/evals/cli';

import { gistRequest, parseGists } from '../../../../convex/convex/lib/messageGist';
import { GIST_WORDS } from '../../../../shared/contracts/messageGist';
import { toConvoMessages } from '../../adapters/convo';
import { gate, type SurfaceImpl } from '../../surface';

// The summary shown in place of a machine's message (messageGists.ts). A
// snapshot is the messages of one call as they are stored, envelope and
// trigger boilerplate included; the request and the reading of the reply are
// prod's own.

export interface MessageGistSnap {
  messages: string[];
}

/** What stands for a record in codecast: a prefixed number, a session's short id, a commit. */
const ID = /\b(?:ct|pl|pri|tr|sd|eg|dp|cl)-\d+|\bjx[0-9a-z]{5,}\b|\b(?=[0-9a-f]*\d)(?=\d*[a-f])[0-9a-f]{7,40}\b/;

const impl: SurfaceImpl = {
  refForms: 'message-gist takes fixtures only, like message-gist@fixture:<case>',

  async capture() {
    throw new UsageError('message-gist moments are fixtures: write the messages into packages/evals/fixtures/message-gist');
  },

  async replay(snap: MessageGistSnap, ctx) {
    const r = await ctx.call(gistRequest(snap.messages));
    const parsed = Object.fromEntries(parseGists(r.text, snap.messages.length));
    return { reply: snap.messages.map((_, i) => `Message ${i + 1}: ${parsed[i] ?? '(no summary)'}`).join('\n'), parsed };
  },

  gates(snap: MessageGistSnap, out) {
    const lines = Object.values(out.parsed as Record<number, string>);
    const withId = lines.find((l) => ID.test(l));
    const words = (l: string) => l.split(/\s+/).length;
    // A few words over still reads at a glance; a quarter over is a paragraph.
    const long = lines.find((l) => words(l) > GIST_WORDS * 1.25);
    return [
      gate('parse', lines.length === snap.messages.length, `${lines.length} of ${snap.messages.length} messages summarized`),
      gate('no-ids', !withId, withId ? `an id in: ${withId}` : 'no summary carries an id'),
      gate('length', !long, long ? `${words(long)} words, ${GIST_WORDS} asked for: ${long}` : 'every summary keeps to its length'),
    ];
  },

  describe: (snap: MessageGistSnap) => toConvoMessages(snap.messages.map((content, i) => ({ line: i + 1, role: 'user', content, timestamp: i }))),

  productionReply: () => null,
};

export default impl;
