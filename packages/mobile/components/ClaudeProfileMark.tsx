import { View as RNView } from 'react-native';
import Svg, { Path } from 'react-native-svg';
import FontAwesome from '@expo/vector-icons/FontAwesome';
import { useTheme } from '@/constants/Theme';
import { AgentGlyph } from '@/components/AgentLogo';
import { PROFILE_FA_ICONS, profileIconAgent, type GenericProfileIcon } from '@/lib/claudeProfileIcons';
import { KIMI_MARK_PATH, type ClaudeProfileColor, type ClaudeProfileIcon } from '@codecast/shared/contracts/claudeProfileLook';

/** A Claude provider profile's icon in its color. An agent mark keeps its own
 *  colors and wears the profile's color as a ring; Kimi's monogram and a
 *  generic icon take it. */
export function ClaudeProfileMark({ icon, color, size = 16 }: { icon: ClaudeProfileIcon; color?: ClaudeProfileColor | null; size?: number }) {
  const Theme = useTheme();
  const tint = color ? Theme[color] : Theme.textMuted;
  const agent = profileIconAgent(icon);
  if (agent) {
    return (
      <RNView style={{ padding: 2, borderRadius: 5, borderWidth: color ? 1.5 : 0, borderColor: tint }}>
        <AgentGlyph agentType={agent} size={size} />
      </RNView>
    );
  }
  if (icon === 'kimi') {
    return (
      <RNView style={{ width: size + 4, alignItems: 'center' }}>
        <Svg width={size} height={size} viewBox="0 0 24 24"><Path d={KIMI_MARK_PATH} fill={tint} /></Svg>
      </RNView>
    );
  }
  return <FontAwesome name={PROFILE_FA_ICONS[icon as GenericProfileIcon] as never} size={size} color={tint} style={{ width: size + 4, textAlign: 'center' }} />;
}
