// Where a landed change is on each target (docs/architecture/changes.md CH12): its deploy there, why one that waits
// cannot be sent from here, and what the target runs now.
import { View as RNView } from 'react-native';
import { useRouter } from 'expo-router';
import Feather from '@/components/glyphs/Feather';
import { useT } from '@codecast/web/hooks/useI18n';
import { reachName } from '@codecast/shared/contracts/deployReach';
import { targetNow } from '@codecast/web/lib/changes/page';
import type { CodeChangeView } from '@codecast/web/lib/changes/record';
import { Text as RNText } from '@/components/Themed';
import { CHROME_FONT_CAP, useTheme } from '@/constants/Theme';
import { NOW_GLYPH } from '@/components/ChangeText';
import { changeColor } from '@/lib/changeColor';
import { RelativeTime } from '@/components/RelativeTime';
import { shortSha } from '@/lib/changeScreen';
import { spoken } from '@/lib/spoken';
import type { runningRows } from '@/lib/changeStanding';
import { StageLine, stageStyles } from './StageLine';
import { useDeployWaits } from './useDeployWaits';

/** Each target's deploy of it, in the word a change that goes to that target alone would have. One not deployed yet opens the Deploys screen, where it waits. */
export function Targets({ change }: { change: CodeChangeView }) {
  const Theme = useTheme();
  const t = useT();
  const router = useRouter();
  const waits = useDeployWaits(change);
  return (
    <>
      {(change.reach?.targets ?? []).map((x) => {
        const n = targetNow(x);
        const tint = changeColor(Theme, n.tone);
        const glyph = NOW_GLYPH[n.state];
        const route = x.deploy ? `/deploy/${x.deploy.short_id}` : '/deploys';
        return (
          <StageLine
            key={x.target}
            mark={glyph ? <Feather name={glyph} size={13} color={tint} /> : null}
            title={reachName(x)}
            // A deploy that failed says why; one that waits, why it cannot be sent from here.
            under={x.deploy?.note ?? waits.find((w) => w.name === x.target)?.why}
            says={t(n.word)}
            at={x.deploy?.at}
            meta={(
              <RNView style={stageStyles.metaRow}>
                <RNText maxFontSizeMultiplier={CHROME_FONT_CAP} style={[stageStyles.lineMeta, { color: tint }]} numberOfLines={1}>{t(n.word)}</RNText>
                {x.deploy ? <RelativeTime timestamp={x.deploy.at} style={stageStyles.lineMeta} /> : null}
              </RNView>
            )}
            onPress={() => router.push(route as never)}
            testID={`change-target-${x.target}`}
          />
        );
      })}
    </>
  );
}

/** What each target runs now: this change's version, or the one it went back to. */
export function RunningNow({ rows }: { rows: ReturnType<typeof runningRows> }) {
  const Theme = useTheme();
  const t = useT();
  const router = useRouter();
  return (
    <>
      {rows.map(({ target, name, back, stale, at }) => (
        <StageLine
          key={target}
          mark={<Feather name={back ? 'corner-down-left' : stale ? 'clock' : 'check'} size={13} color={back ? Theme.orange : stale ? Theme.textMuted : Theme.green} />}
          title={name}
          says={spoken(back ? t('back on') : stale ? t('still on') : null, at.sha && shortSha(at.sha))}
          at={at.at}
          meta={(
            <RNView style={stageStyles.metaRow}>
              {back || stale ? <RNText maxFontSizeMultiplier={CHROME_FONT_CAP} style={stageStyles.lineMeta}>{back ? t('back on') : t('still on')}</RNText> : null}
              {at.sha ? <RNText maxFontSizeMultiplier={CHROME_FONT_CAP} style={stageStyles.sha}>{shortSha(at.sha)}</RNText> : null}
              <RelativeTime timestamp={at.at} style={stageStyles.lineMeta} />
            </RNView>
          )}
          onPress={() => router.push(`/deploy/${at.short_id}` as never)}
          testID={`change-live-${target}`}
        />
      ))}
    </>
  );
}
