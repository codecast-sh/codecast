import { Platform, Share, type ShareContent } from 'react-native';
import { coverWhile, stopReadAloudForCover } from '@/lib/readAloud/cover';

function openSheet(content: ShareContent): void {
  // The sheet hides the Stop pill of a reply being read: the voice stops as it opens.
  stopReadAloudForCover();
  // A new reply is not read under the sheet.
  const closed = Share.share(content).catch(() => {});
  coverWhile(closed);
}

/** Open the system share sheet on one link. iOS reads `url` as the link and
 *  would add `message` as a second one ("2 Links"); Android has no `url`, so
 *  there the link rides as the message. */
export function shareLink(url: string): void {
  openSheet(Platform.OS === 'ios' ? { url } : { message: url });
}

/** Open the system share sheet on words: a message's text. */
export function shareText(message: string): void {
  openSheet({ message });
}
