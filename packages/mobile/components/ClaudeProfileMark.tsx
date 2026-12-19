import { View as RNView } from 'react-native';
import Svg, { Path } from 'react-native-svg';
import FontAwesome from '@expo/vector-icons/FontAwesome';
import { useTheme } from '@/constants/Theme';
import { AgentGlyph, AgentLogoSvg } from '@/components/AgentLogo';
import { PROFILE_FA_ICONS, profileIconAgent, type GenericProfileIcon } from '@/lib/claudeProfileIcons';
import { KIMI_MARK_PATH, type ClaudeProfileColor, type ClaudeProfileIcon } from '@codecast/shared/contracts/claudeProfileLook';

/** A Claude provider profile's icon in its color. An agent mark keeps its own
 *  colors and wears the profile's color as a ring; Kimi's monogram and a
 *  generic icon take it. `tile` is the little agent tile a session's face
 *  carries: a brand logo with the color as a thin ring, and every other icon
 *  white on a tile of the color. */
export function ClaudeProfileMark({ icon, color, size = 16, tile = false, tint: inkOverride }: { icon: ClaudeProfileIcon; color?: ClaudeProfileColor | null; size?: number; tile?: boolean; /** An ink of its own (a project's color, which the palette may not name). */ tint?: string }) {
  const Theme = useTheme();
  const tint = inkOverride ?? (color ? Theme[color] : Theme.textMuted);
  const agent = profileIconAgent(icon);
  if (tile) {
    if (agent) {
      const logo = <AgentLogoSvg agentType={agent} size={size} />;
      return color ? <RNView style={{ borderRadius: 4, borderWidth: 1, borderColor: tint }}>{logo}</RNView> : logo;
    }
    return (
      <RNView style={{ width: size, height: size, borderRadius: 3, backgroundColor: tint, alignItems: 'center', justifyContent: 'center' }}>
        {icon === 'kimi' ? (
          <Svg width={size * 0.7} height={size * 0.7} viewBox="0 0 24 24"><Path d={KIMI_MARK_PATH} fill="white" /></Svg>
        ) : (
          <FontAwesome name={PROFILE_FA_ICONS[icon as GenericProfileIcon] as never} size={size * 0.62} color="white" />
        )}
      </RNView>
    );
  }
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
