// A repo's icon on a phone row, in place of the project's colored dot: the
// daemon's guessed image (a storage object, resolved like an uploaded pick),
// or the person's pick. The rule is lib/repoIconMark; the web draws the same
// in components/identity/RepoIconMark.
import { Image, View as RNView } from 'react-native';
import { Text } from '@/components/Themed';
import { ClaudeProfileMark } from '@/components/ClaudeProfileMark';
import { repoMarkSpec, type RepoMarkSpec } from '@/lib/repoIconMark';
import { serverImageSource } from '@/lib/serverSources';
import { useStorageImageUrl } from '@codecast/web/hooks/useStorageImageUrl';
import { useRepoIconView } from '@codecast/web/hooks/useRepoIcon';
import type { RepoIconView } from '@codecast/shared/contracts/repoIcon';

// An Image, never markup: whatever the bytes are, the phone draws them as a picture.
function Stored({ storageId, size, fallback }: { storageId: string; size: number; fallback: React.ReactNode }) {
  const url = useStorageImageUrl(storageId);
  if (typeof url !== 'string') return <>{fallback}</>;
  return <Image source={serverImageSource(url)} style={{ width: size, height: size, borderRadius: 3 }} accessibilityIgnoresInvertColors />;
}

export function RepoIconSpecMark({ spec, size, fallback = null }: { spec: RepoMarkSpec; size: number; fallback?: React.ReactNode }) {
  if (spec.kind === 'glyph') return <RNView style={{ width: size, alignItems: 'center' }}><ClaudeProfileMark icon={spec.icon} size={size - 1} /></RNView>;
  if (spec.kind === 'emoji') return <RNView style={{ width: size, alignItems: 'center', overflow: 'hidden' }}><Text numberOfLines={1} ellipsizeMode="clip" style={{ fontSize: size - 2, lineHeight: size + 1 }}>{spec.emoji}</Text></RNView>;
  return <Stored storageId={spec.storageId} size={size} fallback={fallback} />;
}

export function RepoIconViewMark({ view, size = 13 }: { view: Exclude<RepoIconView, { kind: 'letter' }>; size?: number }) {
  const spec = repoMarkSpec(view);
  return spec ? <RepoIconSpecMark spec={spec} size={size} /> : null;
}

/** The mark a session's repo wears, or `fallback` (the dot) when it has no icon. */
export function RepoIconOrDot({ repo, size = 13, fallback }: { repo?: object; size?: number; fallback: React.ReactNode }) {
  const spec = repoMarkSpec(useRepoIconView((repo ?? {}) as { git_remote_url?: unknown; user_id?: unknown }));
  return spec ? <RepoIconSpecMark spec={spec} size={size} fallback={fallback} /> : <>{fallback}</>;
}
