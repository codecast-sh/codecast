import { Modal, type ModalProps } from 'react-native';
import { useReadAloudCover } from '@/lib/readAloud/cover';

/**
 * React Native's `Modal`, for every view that can open over a conversation. A
 * modal takes every press, so the Stop pill of a read-aloud under it is out of
 * reach: while one is up (`visible`, which is true when left out) the voice is
 * stopped (lib/readAloud/cover). Use this and never `Modal` itself:
 * lib/readAloud/modalGuard.test.ts fails on a file that imports `Modal` from
 * react-native.
 */
export function CoverModal(props: ModalProps) {
  useReadAloudCover(props.visible ?? true);
  return <Modal {...props} />;
}
