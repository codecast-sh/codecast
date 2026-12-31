// A stopped run's Resume press on the phone, the same as the web's Ship bar (web lib/ship/resumeAt.ts,
// hooks/useResumeAt.ts): a native button that resumes the run at the station its reason names (Landing unknown and
// Land cut off resume at Land). It reads Resuming… until the run moves on, which takes the stop and this press with
// it, and a refusal says the server's own words under it. The run card and the run screen both show it.
import React from 'react';
import { StyleSheet, View as RNView } from 'react-native';
import { Text as RNText } from '@/components/Themed';
import { CHROME_FONT_CAP, useTheme } from '@/constants/Theme';
import { useResumeAt } from '@codecast/web/hooks/useResumeAt';
import { resumeWords, type ResumeAt } from '@codecast/web/lib/ship/resumeAt';
import { resumeAtLedger } from '@codecast/web/components/consequential/resumeLedger';
import { ledgerLines } from '@codecast/web/components/consequential/roleOnline';
import { ActionButton } from '@/components/objects/ObjectParts';
import { appAlert } from '@/lib/popups';

export function ResumeAtAction({ runId, resume, below }: { runId: string; resume: ResumeAt; /** Under a line of words, not in a row of its own. */ below?: boolean }) {
  const Theme = useTheme();
  const { state, press } = useResumeAt(runId, resume.at);
  const pending = state.kind === 'pending';
  return (
    <RNView style={[styles.wrap, below && styles.below]}>
      <ActionButton
        icon="play"
        label={pending ? 'Resuming…' : resumeWords(resume)}
        color={Theme.blue}
        filled
        disabled={pending}
        onPress={() => {
          // It may push to main and deploy: the same review as the web's, as an alert (AGENTS.md, consequential presses).
          const l = resumeAtLedger(resume);
          appAlert(l.name, ledgerLines(l).join('\n'), [{ text: l.keep ?? 'Not now', style: 'cancel' }, { text: l.confirm, onPress: () => void press() }]);
        }}
        testID="resume-at"
      />
      {state.kind === 'refused' ? (
        <RNText style={[styles.refused, { color: Theme.red }]} maxFontSizeMultiplier={CHROME_FONT_CAP} accessibilityRole="alert" testID="resume-at-refused">Could not resume: {state.why}</RNText>
      ) : null}
    </RNView>
  );
}

const styles = StyleSheet.create({
  wrap: { alignItems: 'flex-start', gap: 6 },
  below: { marginTop: 6 },
  refused: { fontSize: 13, lineHeight: 18 },
});
