import { Platform, Share } from 'react-native';
import { stopReadAloudForCover } from '@/lib/readAloud/cover';

/** Open the system share sheet on one link. iOS reads `url` as the link and
 *  would add `message` as a second one ("2 Links"); Android has no `url`, so
 *  there the link rides as the message. */
export function shareLink(url: string): void {
  // The sheet hides the Stop pill of a reply being read: the voice stops as it opens.
  stopReadAloudForCover();
  void Share.share(Platform.OS === 'ios' ? { url } : { message: url }).catch(() => {});
}
