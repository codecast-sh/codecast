import { useMemo, useState } from "react";
import { Image, Pressable, ScrollView, View } from "react-native";
import * as Haptics from "expo-haptics";
import { Ionicons } from "@expo/vector-icons";
import { useOutgoingRings } from "@codecast/web/hooks/useCallRoom";
import { getLivekit } from "@/lib/calls/livekitNative";
import { AgentTileButtons } from "@/components/calls/AgentControls";
import { guestIdFromIdentity } from "@codecast/shared/contracts";
import { Track } from "livekit-client";
import { Text } from "@/components/Themed";
import { CHROME_FONT_CAP, SolarizedLight as Theme } from "@/constants/Theme";
import { flipCamera, getRoom, joiningWords, type CallSnapshot } from "@/lib/calls/callManager";
import { useGuestRemover } from "@/components/calls/GuestDoor";
import { stageGrid, stageMode, type Box } from "@/lib/calls/stageLayout";
import { firstName, participantName } from "@/components/calls/callNames";
import { styles } from "@/components/calls/callStageStyles";
import { TileReactions } from "@/components/calls/CallReactions";
import { serverImageSource } from "@/lib/serverSources";

// VideoTrack from the guarded native module: on a binary without the LiveKit
// natives it is null and the stage renders avatars only (joinCall refuses to
// connect there anyway, so no video track can exist).
// Resolved at render, so the route module does not load LiveKit at boot.
export function VideoTrack(props: any) {
  const View = getLivekit()?.VideoTrack as any;
  return View ? <View {...props} /> : null;
}

export type Person = CallSnapshot["participants"][number];
export type CamRef = { participant: any; publication: any; source: any };
export type ScreenTile = { id: string; ref: CamRef; owner: string; isLocal: boolean };

/** Track references, straight from the Room (the snapshot's participants
 *  carry flags; the video objects live on the Room itself). */
export function useStageTracks(call: CallSnapshot): { cams: Map<string, CamRef>; screen: ScreenTile | null } {
  const room = getRoom();
  return useMemo(() => {
    const cams = new Map<string, CamRef>();
    let screen: ScreenTile | null = null;
    if (room) {
      for (const p of [room.localParticipant, ...room.remoteParticipants.values()]) {
        const scr = p.getTrackPublication(Track.Source.ScreenShare);
        if (!screen && scr?.track && (p.isLocal || scr.isSubscribed)) {
          screen = { id: `screen:${p.identity}`, ref: { participant: p, publication: scr, source: Track.Source.ScreenShare }, owner: p.name || p.identity, isLocal: p.isLocal };
        }
        const cam = p.getTrackPublication(Track.Source.Camera);
        if (cam?.track && !cam.isMuted && (p.isLocal || cam.isSubscribed)) {
          cams.set(p.identity, { participant: p, publication: cam, source: Track.Source.Camera });
        }
      }
    }
    return { cams, screen };
    // call.participants is the change signal for track topology.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [room, call.participants]);
}

/** The people. Grid, focus or alone (lib/calls/stageLayout), or, with the
 *  thread open, one strip of small tiles so the sheet gets the screen. */
export function Stage({ call, compact, onAddPeople }: { call: CallSnapshot; compact: boolean; onAddPeople: () => void }) {
  const [box, setBox] = useState<Box | null>(null);
  const [focusId, setFocusId] = useState<string | null>(null);
  const { cams, screen } = useStageTracks(call);
  const speaking = useMemo(() => new Set(call.speaking), [call.speaking]);
  const removeGuest = useGuestRemover(call.roomKey);
  const { ringingLine, settledLine } = useOutgoingRings(call.roomKey);
  const self = call.participants.find((p) => p.isLocal) ?? null;
  const remotes = call.participants.filter((p) => !p.isLocal);
  // One or two others: you float in the corner, the way a phone call shows
  // you. More, and you take a seat in the grid, where a corner would cover
  // somebody.
  const floatSelf = remotes.length <= 2;
  const mode = stageMode({ focusId, screenId: screen?.id ?? null, remoteIds: remotes.map((p) => p.identity) });

  // A guest's face, held, asks whether to put them out (useGuestRemover);
  // anyone else's face is not a button for that.
  const onLongPress = (p: Person) => {
    const guestId = guestIdFromIdentity(p.identity);
    if (!guestId || !removeGuest) return;
    removeGuest(guestId, firstName(p.name ?? ""));
  };
  const onTap = (id: string) => {
    void Haptics.selectionAsync();
    setFocusId((f) => (f === id ? null : id));
  };
  const tile = (p: Person, style: any, size: "full" | "small" = "full") => (
    <PersonTile
      key={p.identity}
      person={p}
      cam={cams.get(p.identity) ?? null}
      speaking={speaking.has(p.identity)}
      roomKey={call.roomKey}
      style={style}
      size={size}
      onPress={p.isLocal ? undefined : () => onTap(p.identity)}
      onLongPress={() => onLongPress(p)}
    />
  );

  if (compact) {
    return (
      <View style={[styles.stripStage, call.reconnecting && styles.dimmed]}>
        <ScrollView horizontal showsHorizontalScrollIndicator={false} contentContainerStyle={styles.stripRow}>
          {screen && <ScreenTileView screen={screen} style={styles.stripScreen} small />}
          {remotes.map((p) => tile(p, styles.stripTile, "small"))}
          {self && tile(self, styles.stripTile, "small")}
        </ScrollView>
      </View>
    );
  }

  const note =
    call.phase === "connecting" ? joiningWords(call) : ringingLine ?? settledLine ?? (remotes.length === 0 ? "just you so far" : null);

  return (
    <View style={styles.stage}>
      <View style={[styles.stageBody, call.reconnecting && styles.dimmed]} onLayout={(e) => setBox(e.nativeEvent.layout)}>
        {box && mode.kind === "alone" && self && (
          <View style={styles.aloneWrap}>
            {cams.get(self.identity) ? (
              tile(self, { width: box.width, height: box.height })
            ) : (
              <View style={styles.aloneAvatar}>
                <Avatar person={self} size={112} speaking={speaking.has(self.identity)} />
                {note && <Text style={styles.dimNote} maxFontSizeMultiplier={CHROME_FONT_CAP}>{note}</Text>}
                {call.phase === "connected" && !ringingLine && (
                  <Pressable onPress={onAddPeople} style={({ pressed }) => [styles.addBtn, pressed && styles.pressed]} accessibilityRole="button" accessibilityLabel="Add people: ring teammates into this call">
                    <Ionicons name="person-add-outline" size={14} color={Theme.bgAlt} />
                    <Text style={styles.addBtnText} maxFontSizeMultiplier={CHROME_FONT_CAP}>Add people</Text>
                  </Pressable>
                )}
                {/* Last, so it draws over the face: my own reaction, seen while I wait. */}
                <TileReactions identity={self.identity} />
              </View>
            )}
            {cams.get(self.identity) && note && (
              <View style={styles.notePill}>
                <Text style={styles.notePillText} maxFontSizeMultiplier={CHROME_FONT_CAP}>{note}</Text>
              </View>
            )}
          </View>
        )}
        {box && mode.kind === "grid" && <GridStage people={floatSelf || !self ? remotes : [...remotes, self]} box={box} render={tile} />}
        {box && mode.kind === "focus" && (
          <View style={styles.focusWrap}>
            {mode.screen && screen ? (
              <Pressable style={styles.hero} onPress={() => focusId && onTap(focusId)} accessibilityLabel="Shared screen">
                <ScreenTileView screen={screen} style={styles.fill} />
              </Pressable>
            ) : (
              (() => {
                const p = remotes.find((r) => r.identity === mode.id);
                return p ? tile(p, styles.hero) : null;
              })()
            )}
            {focusId && <Pressable
              onPress={() => {
                void Haptics.selectionAsync();
                setFocusId(null);
              }}
              hitSlop={8}
              style={({ pressed }) => [styles.unfocusBtn, pressed && styles.pressed]}
              accessibilityRole="button"
              accessibilityLabel="Show everyone"
            >
              <Ionicons name="grid-outline" size={15} color={Theme.bgAlt} />
            </Pressable>}
            {(() => {
              // In focus you wait in the strip with the rest, not over the hero.
              const rest = [...remotes.filter((p) => p.identity !== mode.id), ...(self ? [self] : [])];
              const showScreen = screen && !mode.screen;
              return (
                <ScrollView horizontal showsHorizontalScrollIndicator={false} style={styles.filmstrip} contentContainerStyle={[styles.stripRow, styles.stripRowFlush]}>
                  {showScreen && (
                    <Pressable onPress={() => onTap(screen!.id)} accessibilityLabel="Show the shared screen">
                      <ScreenTileView screen={screen!} style={styles.stripScreen} small />
                    </Pressable>
                  )}
                  {rest.map((p) => tile(p, styles.stripTile, "small"))}
                </ScrollView>
              );
            })()}
          </View>
        )}
        {box && mode.kind === "grid" && floatSelf && self && <SelfView person={self} cam={cams.get(self.identity) ?? null} speaking={speaking.has(self.identity)} />}
      </View>
      {call.reconnecting && (
        <View style={styles.reconnecting} pointerEvents="none">
          <View style={[styles.greenDot, { backgroundColor: Theme.yellow }]} />
          <Text style={styles.reconnectingText} maxFontSizeMultiplier={CHROME_FONT_CAP}>reconnecting</Text>
        </View>
      )}
    </View>
  );
}

export function GridStage({ people, box, render }: { people: Person[]; box: Box; render: (p: Person, style: any) => React.ReactNode }) {
  const grid = stageGrid(people.length, box);
  const rows: Person[][] = [];
  for (let i = 0; i < people.length; i += grid.cols) rows.push(people.slice(i, i + grid.cols));
  return (
    <View style={styles.grid}>
      {rows.map((row, i) => (
        <View key={i} style={styles.gridRow}>
          {row.map((p) => render(p, grid.tile))}
        </View>
      ))}
    </View>
  );
}

/** One person: their camera, else their face on a card. Name, mute and the
 *  speaking ring the same either way. */
export function PersonTile({
  person,
  cam,
  speaking,
  roomKey,
  style,
  size,
  onPress,
  onLongPress,
}: {
  person: Person;
  cam: CamRef | null;
  speaking: boolean;
  roomKey?: string | null;
  style: any;
  size: "full" | "small";
  onPress?: () => void;
  onLongPress?: () => void;
}) {
  const small = size === "small";
  const name = person.isLocal ? "you" : participantName(person.identity, person.name);
  const [tileBox, setTileBox] = useState<Box | null>(null);
  const avatarSize = small ? 40 : Math.max(48, Math.min(112, Math.min(tileBox?.width ?? 200, tileBox?.height ?? 200) * 0.36));
  return (
    <Pressable
      style={[styles.tile, small && styles.tileSmall, style]}
      onPress={onPress}
      onLongPress={onLongPress}
      delayLongPress={400}
      onLayout={(e) => setTileBox(e.nativeEvent.layout)}
      accessibilityRole={onPress ? "button" : undefined}
      accessibilityLabel={`${name}${person.micMuted ? ", muted" : ""}${speaking ? ", speaking" : ""}`}
    >
      {cam ? (
        <VideoTrack trackRef={cam} style={styles.fill} objectFit="cover" mirror={person.isLocal} />
      ) : (
        <View style={styles.tileFace}>
          <Avatar person={person} size={avatarSize} speaking={false} />
        </View>
      )}
      <TileReactions identity={person.identity} small={small} />
      <View style={[styles.plate, small && styles.plateSmall]}>
        {person.micMuted && <Ionicons name="mic-off" size={small ? 9 : 11} color={Theme.red} />}
        <Text style={[styles.plateText, small && styles.plateTextSmall]} numberOfLines={1} maxFontSizeMultiplier={CHROME_FONT_CAP}>
          {name}
        </Text>
      </View>
      <View pointerEvents="none" style={[styles.tileRing, speaking && styles.tileRingOn]} />
      {roomKey !== undefined && <AgentTileButtons roomKey={roomKey} identity={person.identity} name={person.name ?? ""} />}
    </Pressable>
  );
}

export function Avatar({ person, size, speaking }: { person: Person; size: number; speaking: boolean }) {
  return (
    <View style={[styles.avatar, { width: size, height: size, borderRadius: size / 2 }, speaking && styles.avatarSpeaking]}>
      {person.image ? (
        <Image source={serverImageSource(person.image)} style={{ width: "100%", height: "100%", borderRadius: size / 2 }} />
      ) : (
        <Text style={[styles.avatarLetter, { fontSize: size * 0.38 }]} maxFontSizeMultiplier={1}>
          {(person.name || "?").charAt(0).toUpperCase()}
        </Text>
      )}
    </View>
  );
}

/** You, floating over the stage's corner while others hold it, with the
 *  flip button on your own camera. */
export function SelfView({ person, cam, speaking }: { person: Person; cam: CamRef | null; speaking: boolean }) {
  return (
    <View style={styles.selfView}>
      {cam ? (
        <VideoTrack trackRef={cam} style={styles.fill} objectFit="cover" mirror />
      ) : (
        <View style={styles.tileFace}>
          <Avatar person={person} size={44} speaking={false} />
        </View>
      )}
      <TileReactions identity={person.identity} small />
      {person.micMuted && (
        <View style={styles.selfMute}>
          <Ionicons name="mic-off" size={10} color={Theme.red} />
        </View>
      )}
      {cam && (
        <Pressable
          onPress={() => {
            void Haptics.selectionAsync();
            void flipCamera();
          }}
          hitSlop={8}
          style={({ pressed }) => [styles.flipBtn, pressed && styles.pressed]}
          accessibilityRole="button"
          accessibilityLabel="Flip camera"
        >
          <Ionicons name="camera-reverse" size={14} color={Theme.bgAlt} />
        </Pressable>
      )}
      <View pointerEvents="none" style={[styles.tileRing, speaking && styles.tileRingOn]} />
    </View>
  );
}

export function ScreenTileView({ screen, style, small }: { screen: ScreenTile; style: any; small?: boolean }) {
  return (
    <View style={[styles.screenTile, style]}>
      <VideoTrack trackRef={screen.ref} style={styles.fill} objectFit="contain" />
      <View style={[styles.plate, small && styles.plateSmall]}>
        <Ionicons name="desktop-outline" size={small ? 9 : 11} color={Theme.bgAlt} />
        <Text style={[styles.plateText, small && styles.plateTextSmall]} numberOfLines={1} maxFontSizeMultiplier={CHROME_FONT_CAP}>
          {screen.isLocal ? "your screen" : participantName(screen.ref.participant.identity, screen.owner, "'s screen")}
        </Text>
      </View>
    </View>
  );
}
