import { useState } from 'react';
import { resyncProfileName } from '@/lib/claudeProfileIcons';
import { ScrollView, StyleSheet, TouchableOpacity, View as RNView } from 'react-native';
import { Text, TextInput } from '@/components/Themed';
import { themedStyles, useTheme } from '@/constants/Theme';
import { useInboxStore } from '@codecast/web/store/inboxStore';
import { ClaudeProfileMark } from '@/components/ClaudeProfileMark';
import {
  CLAUDE_PROFILE_COLORS,
  CLAUDE_PROFILE_ICONS,
  CLAUDE_PROFILE_ICON_LABELS,
  CLAUDE_PROFILE_NAME_MAX,
  claudeProfilesWithLooks,
  type ClaudeProfileLooks,
} from '@codecast/shared/contracts/claudeProfileLook';
import type { DeviceClaudeProfileInventory } from '@codecast/shared/contracts/modelOptions';
import { agentProfilesWithLooks, type AgentProfileDevice, type AgentProfileAgent } from '@codecast/shared/contracts/agentProfile';

type ProfileDevice = { device_id: string; claude_profiles?: DeviceClaudeProfileInventory; claude_profile_looks?: ClaudeProfileLooks };
type ProfileRow = ReturnType<typeof claudeProfilesWithLooks>[number] | ReturnType<typeof agentProfilesWithLooks>[number];
type LookChange = { name?: string; icon?: string; color?: string };

/** One profile: its mark, a name field (the id until named), the icon strip and
 *  the palette. A pick or leaving the field saves it. */
function ProfileLookRow({ save, p, stored }: { save: (profileId: string, change: LookChange) => void; p: ProfileRow; stored: LookChange }) {
  const Theme = useTheme();
  const storedName = stored.name ?? '';
  const [text, setText] = useState({ value: storedName, committed: storedName });
  // A rename elsewhere, or a save the server refused, replaces the text unless the person is mid-edit.
  const synced = resyncProfileName(text, storedName);
  if (synced !== text) setText(synced);
  const value = synced.value;
  const setValue = (v: string) => setText({ ...synced, value: v });
  return (
    <RNView style={styles.row}>
      <RNView style={styles.head}>
        <ClaudeProfileMark icon={p.icon} color={p.color} size={18} />
        <TextInput
          accessibilityLabel={`Name of ${p.id}`}
          value={value}
          onChangeText={setValue}
          onEndEditing={() => { const next = value.replace(/\s+/g, ' ').trim(); if (next === synced.committed) { setText({ ...synced, value: next }); return; } setText({ value: next, committed: next }); save(p.id, { name: next }); }}
          placeholder={p.id}
          placeholderTextColor={Theme.textMuted0}
          maxLength={CLAUDE_PROFILE_NAME_MAX}
          autoCapitalize="none"
          autoCorrect={false}
          style={styles.input}
        />
      </RNView>
      <ScrollView horizontal showsHorizontalScrollIndicator={false} contentContainerStyle={styles.strip}>
        {CLAUDE_PROFILE_ICONS.map((icon) => {
          const selected = stored.icon === icon;
          return (
            <TouchableOpacity
              key={icon}
              accessibilityRole="radio"
              accessibilityState={{ selected }}
              accessibilityLabel={CLAUDE_PROFILE_ICON_LABELS[icon]}
              onPress={() => save(p.id, { icon: selected ? '' : icon })}
              style={[styles.iconBtn, selected && styles.iconBtnOn]}
            >
              <ClaudeProfileMark icon={icon} color={selected ? p.color : null} size={16} />
            </TouchableOpacity>
          );
        })}
      </ScrollView>
      <RNView style={styles.strip}>
        {CLAUDE_PROFILE_COLORS.map((color) => (
          <TouchableOpacity
            key={color}
            accessibilityRole="radio"
            accessibilityState={{ selected: p.color === color }}
            accessibilityLabel={color}
            onPress={() => save(p.id, { color: p.color === color ? '' : color })}
            style={[styles.dot, { backgroundColor: Theme[color] }, p.color === color && { borderColor: Theme.text }]}
          />
        ))}
      </RNView>
    </RNView>
  );
}

/** A machine's Claude provider profiles, one editable row each (Settings > Devices). */
export function ClaudeProfileLookRows({ d }: { d: ProfileDevice }) {
  const setLook = useInboxStore((s) => s.setClaudeProfileLook);
  const rows = claudeProfilesWithLooks(d);
  if (rows.length === 0) return null;
  return (
    <RNView>
      {rows.map((p) => <ProfileLookRow key={p.id} save={(id, change) => setLook(d.device_id, id, change)} p={p} stored={d.claude_profile_looks?.[p.id] ?? {}} />)}
    </RNView>
  );
}

const AGENT_HEADINGS: Record<AgentProfileAgent, string> = { codex: 'Codex profiles', opencode: 'OpenCode profiles' };

/** A machine's profiles of an agent after Claude, one editable row each (Settings > Devices). */
export function AgentProfileLookRows({ d, agent }: { d: AgentProfileDevice & { device_id: string }; agent: AgentProfileAgent }) {
  const setLook = useInboxStore((s) => s.setAgentProfileLook);
  const rows = agentProfilesWithLooks(d, agent);
  if (rows.length === 0) return null;
  return (
    <RNView>
      <Text style={styles.heading}>{AGENT_HEADINGS[agent]}</Text>
      {rows.map((p) => <ProfileLookRow key={p.id} save={(id, change) => setLook(d.device_id, agent, id, change)} p={p} stored={d.agent_profile_looks?.[agent]?.[p.id] ?? {}} />)}
    </RNView>
  );
}

const styles = themedStyles((Theme) => StyleSheet.create({
  heading: { paddingLeft: 52, paddingRight: 16, paddingBottom: 6, fontSize: 12, color: Theme.textMuted },
  row: { paddingLeft: 52, paddingRight: 16, paddingBottom: 12, gap: 8 },
  head: { flexDirection: 'row', alignItems: 'center', gap: 10 },
  input: { flex: 1, fontSize: 15, color: Theme.text, paddingVertical: 4, borderBottomWidth: StyleSheet.hairlineWidth, borderBottomColor: Theme.borderLight },
  strip: { flexDirection: 'row', gap: 6, alignItems: 'center' },
  iconBtn: { padding: 7, borderRadius: 8, borderWidth: 1, borderColor: 'transparent' },
  iconBtnOn: { borderColor: Theme.border, backgroundColor: Theme.bg },
  dot: { width: 22, height: 22, borderRadius: 11, borderWidth: 2, borderColor: 'transparent' },
}));
