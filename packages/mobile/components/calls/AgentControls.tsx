import { useCallback } from "react";
import { Pressable, StyleSheet, View } from "react-native";
import * as Haptics from "expo-haptics";
import { Ionicons } from "@expo/vector-icons";
import { agentFaceConversationId } from "@codecast/shared/contracts";
import { useAgentControls, useAgentMuted, useRoomAgents, type RoomAgent } from "@codecast/web/hooks/useRoomAgents";
import { Text } from "@/components/Themed";
import { SolarizedLight as Theme } from "@/constants/Theme";
import { appAlert } from "@/lib/popups";

// The phone's way to stop an agent in the call, the web stage's twin
// (packages/web/components/calls/AgentControls): Mute for the whole room,
// one tap, undone by the same tap; Remove takes it out of the call. A row
// over the control bar names every agent in the room, and an agent's face
// tile carries the same two buttons.

const firstName = (name: string) => name.split(/\s+/)[0].toLowerCase() || "agent";

function useControls(roomKey: string | null) {
  const refused = useCallback((message: string) => appAlert("Couldn't change the agent", message), []);
  return useAgentControls(roomKey, refused);
}

export function CallAgentsRow({ roomKey, routes }: { roomKey: string | null; routes: Array<{ kind: string; target: string; mode?: string }> | undefined }) {
  const { agents, canMute } = useRoomAgents(roomKey, routes);
  const controls = useControls(roomKey);
  if (agents.length === 0) return null;
  return (
    <View style={styles.row}>
      {agents.map((a) => (
        <AgentChip key={a.id} agent={a} canMute={canMute && a.voiced} {...controls} />
      ))}
    </View>
  );
}

function AgentChip({ agent, canMute, mute, remove }: { agent: RoomAgent; canMute: boolean; mute: (id: string, muted: boolean) => void; remove: (id: string) => void }) {
  const who = firstName(agent.name);
  return (
    <View style={[styles.chip, agent.muted && styles.chipMuted]}>
      <Text style={[styles.chipName, agent.muted && styles.mutedText]} numberOfLines={1}>
        {who}
      </Text>
      {canMute && (
        <Pressable
          hitSlop={6}
          onPress={() => {
            void Haptics.impactAsync(Haptics.ImpactFeedbackStyle.Light);
            mute(agent.id, !agent.muted);
          }}
          style={({ pressed }) => [styles.chipBtn, pressed && styles.pressed]}
          accessibilityRole="button"
          accessibilityState={{ selected: agent.muted }}
          accessibilityLabel={agent.muted ? `Unmute ${who}` : `Mute ${who}`}
        >
          <Ionicons name={agent.muted ? "volume-mute" : "volume-high-outline"} size={17} color={agent.muted ? Theme.yellow : Theme.bgAlt} />
        </Pressable>
      )}
      <Pressable
        hitSlop={6}
        onPress={() => {
          void Haptics.impactAsync(Haptics.ImpactFeedbackStyle.Medium);
          remove(agent.id);
        }}
        style={({ pressed }) => [styles.chipBtn, pressed && styles.pressed]}
        accessibilityRole="button"
        accessibilityLabel={`Remove ${who} from the call`}
      >
        <Ionicons name="person-remove-outline" size={16} color={Theme.bgAlt} />
      </Pressable>
    </View>
  );
}

/** Mute and Remove over an agent's face tile; nothing on anyone else's. */
export function AgentTileButtons({ roomKey, identity, name }: { roomKey: string | null; identity: string; name: string }) {
  const conversationId = agentFaceConversationId(identity);
  const { muted, canMute } = useAgentMuted(roomKey, conversationId);
  const { mute, remove } = useControls(roomKey);
  if (!conversationId) return null;
  const who = firstName(name);
  return (
    <View style={styles.tileBtns}>
      {canMute && (
        <Pressable
          hitSlop={8}
          onPress={() => mute(conversationId, !muted)}
          style={({ pressed }) => [styles.tileBtn, muted && styles.tileBtnMuted, pressed && styles.pressed]}
          accessibilityRole="button"
          accessibilityState={{ selected: muted }}
          accessibilityLabel={muted ? `Unmute ${who}` : `Mute ${who}`}
        >
          <Ionicons name={muted ? "volume-mute" : "volume-high-outline"} size={15} color={muted ? Theme.yellow : "#fff"} />
        </Pressable>
      )}
      <Pressable
        hitSlop={8}
        onPress={() => remove(conversationId)}
        style={({ pressed }) => [styles.tileBtn, pressed && styles.pressed]}
        accessibilityRole="button"
        accessibilityLabel={`Remove ${who} from the call`}
      >
        <Ionicons name="person-remove-outline" size={14} color="#fff" />
      </Pressable>
    </View>
  );
}

const styles = StyleSheet.create({
  row: { flexDirection: "row", flexWrap: "wrap", justifyContent: "center", gap: 8, paddingHorizontal: 18, paddingTop: 6 },
  chip: {
    flexDirection: "row",
    alignItems: "center",
    gap: 2,
    paddingLeft: 12,
    paddingRight: 4,
    paddingVertical: 2,
    borderRadius: 18,
    borderWidth: 1,
    borderColor: "rgba(253,246,227,0.16)",
  },
  chipMuted: { borderColor: "rgba(181,137,0,0.55)", backgroundColor: "rgba(181,137,0,0.12)" },
  chipName: { fontSize: 12, color: Theme.bgAlt, opacity: 0.85, maxWidth: 120, marginRight: 4 },
  mutedText: { color: Theme.yellow, opacity: 1 },
  chipBtn: { padding: 7, borderRadius: 14 },
  tileBtns: { position: "absolute", top: 6, right: 6, flexDirection: "row", gap: 6 },
  tileBtn: { padding: 6, borderRadius: 14, backgroundColor: "rgba(0,27,34,0.7)" },
  tileBtnMuted: { borderWidth: 1, borderColor: Theme.yellow },
  pressed: { opacity: 0.6 },
});
