// A project's mark, the one place the phone draws it: the icon its people set
// (a glyph from the Claude profile icon set in the project's color, an emoji,
// or an uploaded image), else the colored diamond. The rule is lib/projectMark;
// the web draws the same in components/projects/ProjectMark.
import { Image, View as RNView } from 'react-native';
import { Text } from '@/components/Themed';
import { useTheme } from '@/constants/Theme';
import { projectColor } from '@/components/sessionFormat';
import { ClaudeProfileMark } from '@/components/ClaudeProfileMark';
import { projectIdOfSection, projectMarkSpec } from '@/lib/projectMark';
import { serverImageSource } from '@/lib/serverSources';
import { useStorageImageUrl } from '@codecast/web/hooks/useStorageImageUrl';
import { useInboxStore } from '@codecast/web/store/inboxStore';
import { parseProjectIcon } from '@codecast/shared/contracts/projectIcon';

function Diamond({ color, size }: { color: string; size: number }) {
  const side = Math.round(size * 0.55);
  return (
    <RNView style={{ width: size, height: size, alignItems: 'center', justifyContent: 'center' }}>
      <RNView style={{ width: side, height: side, borderRadius: 1.5, backgroundColor: color, transform: [{ rotate: '45deg' }] }} />
    </RNView>
  );
}

function ImageMark({ storageId, size, color }: { storageId: string; size: number; color: string }) {
  const url = useStorageImageUrl(storageId);
  // An Image, never markup. While the address resolves, or when the file is gone, the diamond.
  if (typeof url !== 'string') return <Diamond color={color} size={size} />;
  return <Image source={serverImageSource(url)} style={{ width: size, height: size, borderRadius: 3 }} accessibilityIgnoresInvertColors />;
}

export function ProjectMark({ icon, color, title, size = 12 }: { icon?: string | null; color?: string | null; title?: string | null; size?: number }) {
  const Theme = useTheme();
  const spec = projectMarkSpec({ icon, color, title }, Theme as unknown as Record<string, string | undefined>, projectColor);
  if (spec.kind === 'glyph') return <RNView style={{ width: size + 4, alignItems: 'center' }}><ClaudeProfileMark icon={spec.icon} tint={spec.color} size={size} /></RNView>;
  if (spec.kind === 'emoji') return <RNView style={{ width: size + 4, alignItems: 'center', overflow: 'hidden' }}><Text numberOfLines={1} ellipsizeMode="clip" style={{ fontSize: size, lineHeight: size + 3 }}>{spec.emoji}</Text></RNView>;
  if (spec.kind === 'image') return <ImageMark storageId={spec.storageId} size={size + 2} color={spec.color} />;
  return <Diamond color={spec.color} size={size} />;
}

/** The dot of an inbox section header. A By project (or By goal) group of a
 *  project that has an icon wears it; every other section, and a project
 *  without one, keeps the section's own colored dot. */
export function SectionDot({ section, color }: { section: string; color: string }) {
  const id = projectIdOfSection(section);
  const icon = useInboxStore((s) => (id ? s.projects[id]?.icon : undefined));
  const projectColorName = useInboxStore((s) => (id ? s.projects[id]?.color : undefined));
  const title = useInboxStore((s) => (id ? s.projects[id]?.title : undefined));
  if (id && parseProjectIcon(icon)) return <ProjectMark icon={icon} color={projectColorName} title={title} size={11} />;
  return <RNView style={{ width: 7, height: 7, borderRadius: 4, backgroundColor: color }} />;
}
