// The Vault on the phone: the team's and the viewer's secrets as metadata,
// open requests on top with a masked field to fill each one, and a sheet with
// a secret's details and recent activity. A typed value lives in this screen's
// state and goes straight to secrets.fulfill; it never reaches the store. A
// secret restricted to others is locked: a lock and who has access, nothing else.
import React, { useState } from 'react';
import { Modal, ScrollView, StyleSheet, TouchableOpacity, View as RNView } from 'react-native';
import { useLocalSearchParams } from 'expo-router';
import Feather from '@expo/vector-icons/Feather';
import { type SecretKind, type SecretMeta } from '@codecast/shared/contracts/secrets';
import { useFillRequest, useLinkedSecret, useSecretHistory, useSecrets, useVaultScope } from '@codecast/web/hooks/useSyncSecrets';
import { EMPTY_DRAFT, EVENT_TONE, EVENT_VERB, KIND_LOOK, checkedPayload, envVars, isStub, whereUsed, type ValueDraft } from '@codecast/web/components/secrets/vaultModel';
import { Text as RNText, TextInput } from '@/components/Themed';
import { EntityPill } from '@/components/EntityPill';
import { formatRelativeTime } from '@/components/sessionFormat';
import { Spacing, themedStyles, useTheme } from '@/constants/Theme';
import { SettingsScroll, SettingsGroup, settingsStyles } from './SettingsUI';
import { splitLinks } from '@codecast/shared/contracts/textLinks';
import { openInBrowser } from '@/lib/links';
import { accessChip, accessLines, accessWho, isLocked, lockedLast } from '@/lib/vaultAccess';

/** A request's why with the outside pages it names (a host, a URL) pressable: where the key lives opens in the browser. */
function WhyText({ text }: { text: string }) {
  const Theme = useTheme();
  return (
    <>
      {splitLinks(text).map((p, i) =>
        p.href ? (
          <RNText key={i} style={{ color: Theme.blue, textDecorationLine: 'underline' }} onPress={() => void openInBrowser(p.href!)}>
            {p.text}
          </RNText>
        ) : (
          <React.Fragment key={i}>{p.text}</React.Fragment>
        ),
      )}
    </>
  );
}

const KIND_ICON: Record<SecretKind, React.ComponentProps<typeof Feather>['name']> = { key: 'key', login: 'user', file: 'file-text', signin: 'globe' };

function KindGlyph({ kind }: { kind: SecretKind }) {
  const Theme = useTheme();
  const tone = Theme[KIND_LOOK[kind].tone];
  return (
    <RNView style={[styles.glyph, { backgroundColor: tone + '22' }]}>
      <Feather name={KIND_ICON[kind]} size={14} color={tone} />
    </RNView>
  );
}

export function VaultPage() {
  useTheme();
  const rows = useSecrets();
  const { team: teamScope, personal } = useVaultScope();
  const team = teamScope?.key ?? null;
  const teamName = teamScope?.name ?? 'Team';
  // A request notification links /vault?s=sec-N, which opens here (lib/linkRoutes); one in another team switches to it.
  const { s } = useLocalSearchParams<{ s?: string }>();
  // A pick holds only while the param it was made under stays; a new ?s= wins.
  const [pick, setPick] = useState<{ ref: string | null; s?: string }>({ ref: s ?? null, s });
  const openRef = pick.s === s ? pick.ref : s ?? null;
  const setOpenRef = (ref: string | null) => setPick({ ref, s });
  const { row: open, missing } = useLinkedSecret(rows, openRef);

  // A request being filled reads ready at once, but its card (and the typed
  // draft) stays until fulfill answers, so a refusal can be shown and retried.
  const [filling, setFilling] = useState<string | null>(null);
  const held = (r: SecretMeta) => r._id === filling;
  // A stored secret an agent asked to have replaced waits on the person too: its fill replaces the value in place.
  const requests = rows.filter((r) => r.status === 'requested' || !!r.renewal || held(r));
  const ready = rows.filter((r) => r.status !== 'requested' && !r.renewal && !held(r));
  const teamRows = lockedLast(ready.filter((r) => r.workspace === team));
  const mine = lockedLast(ready.filter((r) => r.workspace === personal));
  const openRow = (r: SecretMeta) => setOpenRef(r.short_id || r._id);

  return (
    <>
      <SettingsScroll>
        {requests.length > 0 && (
          <SettingsGroup title={`Requested · ${requests.length}`}>
            {requests.map((r) => <RequestCard key={r._id} row={r} onOpen={() => openRow(r)} onFilling={(on) => setFilling(on ? r._id : null)} />)}
          </SettingsGroup>
        )}
        {teamRows.length > 0 && (
          <SettingsGroup title={teamName}>
            {teamRows.map((r) => <SecretRow key={r._id} row={r} onPress={() => openRow(r)} />)}
          </SettingsGroup>
        )}
        {mine.length > 0 && (
          <SettingsGroup title="Only me">
            {mine.map((r) => <SecretRow key={r._id} row={r} onPress={() => openRow(r)} />)}
          </SettingsGroup>
        )}
        {rows.length === 0 && (
          <SettingsGroup>
            <RNView style={settingsStyles.row}>
              <RNText style={settingsStyles.muted}>No secrets</RNText>
            </RNView>
          </SettingsGroup>
        )}
      </SettingsScroll>
      <SecretSheet row={open} missing={missing ? openRef : null} scope={open ? (open.workspace === personal ? 'Only me' : teamName) : ''} teamName={teamName} onClose={() => setOpenRef(null)} />
    </>
  );
}

/** A lock in the kind glyph's place: the viewer may not use this secret. */
function LockGlyph() {
  const Theme = useTheme();
  return (
    <RNView style={[styles.glyph, { backgroundColor: Theme.bgHighlight }]}>
      <Feather name="lock" size={14} color={Theme.textMuted0} />
    </RNView>
  );
}

/** Who a restricted secret is open to: the first group or person, "+N" for the rest. */
function AccessChip({ access }: { access: NonNullable<SecretMeta['access']> }) {
  const Theme = useTheme();
  const { first, more } = accessChip(access);
  return (
    <RNView style={styles.chip}>
      <Feather name="lock" size={10} color={Theme.textMuted} />
      <RNText style={styles.chipText} numberOfLines={1}>{first}</RNText>
      {more > 0 ? <RNText style={[styles.chipText, { color: Theme.textMuted0 }]}>+{more}</RNText> : null}
    </RNView>
  );
}

function SecretRow({ row, onPress }: { row: SecretMeta; onPress: () => void }) {
  const Theme = useTheme();
  if (isLocked(row)) return <LockedRow row={row} onPress={onPress} />;
  const where = whereUsed(row);
  const used = [[...where.named, ...where.implied].join(' '), where.sites.join(', ')].filter(Boolean).join(' · ');
  return (
    <TouchableOpacity style={settingsStyles.row} onPress={onPress} activeOpacity={0.6} accessibilityRole="button" accessibilityLabel={row.name}>
      <KindGlyph kind={row.kind} />
      <RNView style={[settingsStyles.rowText, { marginLeft: Spacing.md }]}>
        <RNView style={styles.nameLine}>
          <RNText style={[settingsStyles.label, { flexShrink: 1 }]} numberOfLines={1}>{row.name}</RNText>
          {row.access ? <AccessChip access={row.access} /> : null}
          {/* People who lost access hold this value: it is rotated on the Vault page. */}
          {row.exposed ? <RNText style={[styles.chipText, { color: Theme.orange }]} numberOfLines={1}>Old value out</RNText> : null}
        </RNView>
        {used ? <RNText style={settingsStyles.description} numberOfLines={1}>{used}</RNText> : null}
      </RNView>
      <RNText style={[styles.when, !row.last_used_at && { color: Theme.textMuted0 }]}>
        {row.last_used_at ? formatRelativeTime(row.last_used_at) : 'unused'}
      </RNText>
    </TouchableOpacity>
  );
}

/** A secret restricted to others: dimmed, a lock, and who has access. Its sheet holds only that. */
function LockedRow({ row, onPress }: { row: SecretMeta; onPress: () => void }) {
  const Theme = useTheme();
  return (
    <TouchableOpacity style={settingsStyles.row} onPress={onPress} activeOpacity={0.6} accessibilityRole="button" accessibilityLabel={`${row.name}, locked`}>
      <LockGlyph />
      <RNView style={[settingsStyles.rowText, { marginLeft: Spacing.md }]}>
        <RNText style={[settingsStyles.label, { color: Theme.textMuted }]} numberOfLines={1}>{row.name}</RNText>
        {row.access ? <RNText style={settingsStyles.description} numberOfLines={1}>{accessWho(row.access)}</RNText> : null}
      </RNView>
    </TouchableOpacity>
  );
}

/** An open request: who asked and why, and the field that fills it. */
export function RequestCard({ row, onOpen, onFilling }: { row: SecretMeta; onOpen?: () => void; onFilling?: (on: boolean) => void }) {
  const Theme = useTheme();
  const fill = useFillRequest();
  const [draft, setDraft] = useState<ValueDraft>(EMPTY_DRAFT);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const checked = checkedPayload(row.kind, draft);
  const canSave = 'payload' in checked && !busy;
  const set = (field: keyof ValueDraft) => (v: string) => setDraft((d) => ({ ...d, [field]: v }));
  const save = async () => {
    if (!('payload' in checked) || busy) return;
    setBusy(true);
    setError(null);
    onFilling?.(true);
    const res = await fill(row, checked.payload);
    setBusy(false);
    if ('error' in res) {
      setError(res.error);
    } else {
      setDraft(EMPTY_DRAFT);
    }
    onFilling?.(false);
  };

  const env = envVars(row);
  return (
    <RNView style={styles.request}>
      <TouchableOpacity disabled={!onOpen} style={styles.requestHead} onPress={onOpen} activeOpacity={0.6}>
        <KindGlyph kind={row.kind} />
        <RNText style={[settingsStyles.label, { flex: 1 }]} numberOfLines={1}>{row.name}</RNText>
        <RNText style={styles.when}>{row.requested_by_name ?? ''}{row.requested_by_name ? ' · ' : ''}{formatRelativeTime(row.updated_at)}</RNText>
      </TouchableOpacity>
      {row.renewal ? (
        <RNView style={styles.why}>
          <RNText style={[styles.whyText, { color: Theme.orange }]}>New value · <WhyText text={row.renewal.why} /></RNText>
        </RNView>
      ) : row.requested_from_conversation || row.request_why ? (
        <RNView style={styles.why}>
          {row.requested_from_conversation ? <EntityPill id={row.requested_from_conversation} type="session" /> : null}
          {row.request_why ? <RNText style={styles.whyText}><WhyText text={row.request_why} /></RNText> : null}
        </RNView>
      ) : null}
      {row.kind === 'signin' ? (
        <RNText style={settingsStyles.muted}>Save from a computer</RNText>
      ) : (
        <RNView style={{ gap: 6 }}>
          {row.kind === 'key' && (
            <SecretField value={draft.value} onChange={set('value')} placeholder={env[0] ?? 'Value'} onSubmit={save} />
          )}
          {row.kind === 'login' && (
            <>
              <SecretField value={draft.username} onChange={set('username')} placeholder="Username" plain contentType="username" />
              <SecretField value={draft.password} onChange={set('password')} placeholder="Password" contentType="password" />
              <SecretField value={draft.totp_seed} onChange={set('totp_seed')} placeholder="2FA seed (optional)" onSubmit={save} />
            </>
          )}
          {row.kind === 'file' && (
            <SecretField value={draft.content} onChange={set('content')} placeholder="File contents" plain multiline />
          )}
          <RNView style={styles.saveLine}>
            {error ? <RNText style={[styles.error, { color: Theme.red }]}>{error}</RNText> : <RNView style={{ flex: 1 }} />}
            <TouchableOpacity
              onPress={save}
              disabled={!canSave}
              style={[styles.save, { backgroundColor: canSave ? Theme.yellow : Theme.bgHighlight }]}
              accessibilityRole="button"
              accessibilityState={{ disabled: !canSave }}
            >
              <RNText style={[styles.saveText, { color: canSave ? Theme.bg : Theme.textMuted0 }]}>{busy ? 'Saving' : 'Save'}</RNText>
            </TouchableOpacity>
          </RNView>
        </RNView>
      )}
    </RNView>
  );
}

/** A value field, masked unless `plain`; the eye shows what was typed. */
function SecretField({ value, onChange, placeholder, plain, multiline, contentType, onSubmit }: {
  value: string; onChange: (v: string) => void; placeholder: string; plain?: boolean; multiline?: boolean;
  contentType?: 'username' | 'password'; onSubmit?: () => void;
}) {
  const Theme = useTheme();
  const [shown, setShown] = useState(false);
  const masked = !plain && !shown;
  return (
    <RNView style={styles.field}>
      <TextInput
        style={[styles.input, multiline && { minHeight: 72, textAlignVertical: 'top' }]}
        value={value}
        onChangeText={onChange}
        placeholder={placeholder}
        placeholderTextColor={Theme.textMuted0}
        secureTextEntry={masked}
        multiline={multiline}
        autoCapitalize="none"
        autoCorrect={false}
        spellCheck={false}
        textContentType={contentType ?? 'none'}
        autoComplete={contentType ?? 'off'}
        returnKeyType={onSubmit ? 'done' : 'next'}
        onSubmitEditing={onSubmit}
      />
      {!plain && (
        <TouchableOpacity onPress={() => setShown((v) => !v)} hitSlop={{ top: 10, bottom: 10, left: 10, right: 10 }} accessibilityLabel={shown ? 'Hide' : 'Show'}>
          <Feather name={shown ? 'eye-off' : 'eye'} size={15} color={Theme.textMuted} />
        </TouchableOpacity>
      )}
    </RNView>
  );
}

/** A secret's metadata and its latest activity, in a sheet over the list. */
/** A secret's details, or for a link no workspace of the viewer's holds (`missing`), its name and that it is not there. */
function SecretSheet({ row, missing, scope, teamName, onClose }: { row: SecretMeta | undefined; missing: string | null; scope: string; teamName: string; onClose: () => void }) {
  const Theme = useTheme();
  return (
    <Modal visible={!!row || !!missing} animationType="slide" presentationStyle="pageSheet" onRequestClose={onClose}>
      {missing && !row ? (
        <RNView style={styles.sheet}>
          <RNView style={styles.sheetHead}>
            <RNText style={styles.sheetTitle} numberOfLines={1}>{missing}</RNText>
            <TouchableOpacity onPress={onClose} hitSlop={{ top: 10, bottom: 10, left: 10, right: 10 }} accessibilityLabel="Close">
              <Feather name="x" size={20} color={Theme.textMuted} />
            </TouchableOpacity>
          </RNView>
          <RNView style={styles.sheetBody}>
            <RNText style={settingsStyles.muted}>Not in your workspaces</RNText>
          </RNView>
        </RNView>
      ) : row ? (
        <RNView style={styles.sheet}>
          <RNView style={styles.sheetHead}>
            {isLocked(row) ? <LockGlyph /> : <KindGlyph kind={row.kind} />}
            <RNText style={styles.sheetTitle} numberOfLines={1}>{row.name}</RNText>
            <TouchableOpacity onPress={onClose} hitSlop={{ top: 10, bottom: 10, left: 10, right: 10 }} accessibilityLabel="Close">
              <Feather name="x" size={20} color={Theme.textMuted} />
            </TouchableOpacity>
          </RNView>
          {isLocked(row) ? (
            <ScrollView contentContainerStyle={styles.sheetBody}>
              <SettingsGroup>
                <Field label="Kind" value={`${KIND_LOOK[row.kind].label} · locked`} />
                <Field label="Scope" value={scope} />
                <Field label="You" value="No access" />
              </SettingsGroup>
              {row.access ? <AccessGroup access={row.access} teamName={teamName} /> : null}
            </ScrollView>
          ) : (
          <ScrollView contentContainerStyle={styles.sheetBody}>
            <SettingsGroup>
              <Field label="Kind" value={row.status === 'requested' ? `${KIND_LOOK[row.kind].label} · requested` : KIND_LOOK[row.kind].label} />
              <Field label="Scope" value={scope} />
              {row.kind !== 'signin' && <Field label="Env" value={envVars(row).join('\n')} />}
              {!!row.sites?.length && <Field label="Sites" value={row.sites.join('\n')} />}
              {!!row.note && <Field label="Note" value={row.note} />}
              {!!row.fingerprint && <Field label="Value" value={row.fingerprint} />}
              {!!row.signin_expires_at && <Field label="Expires" value={new Date(row.signin_expires_at).toLocaleDateString('en-US', { month: 'short', day: 'numeric', year: 'numeric' })} />}
              <Field label="Added" value={`${row.created_by_name ?? 'Someone'} · ${formatRelativeTime(row.created_at)}`} />
              {!!row.rotated_at && <Field label="Replaced" value={formatRelativeTime(row.rotated_at)} />}
              <Field
                label="Last used"
                value={row.last_used_at ? formatRelativeTime(row.last_used_at) : 'Never'}
                extra={row.last_used_by_conversation ? <EntityPill id={row.last_used_by_conversation} type="session" /> : null}
              />
              <Field label="Reads" value={String(row.use_count ?? 0)} />
            </SettingsGroup>
            {row.access ? <AccessGroup access={row.access} teamName={teamName} /> : null}
            <Activity row={row} />
          </ScrollView>
          )}
        </RNView>
      ) : null}
    </Modal>
  );
}

/** Who has access to a restricted secret: everyone in the team, then each group and person, with their role. */
function AccessGroup({ access, teamName }: { access: NonNullable<SecretMeta['access']>; teamName: string }) {
  return (
    <SettingsGroup title="Access">
      {accessLines(access, teamName).map((l) => <Field key={l.who} label={l.who} value={l.role} wide />)}
    </SettingsGroup>
  );
}

function Field({ label, value, extra, wide }: { label: string; value: string; extra?: React.ReactNode; wide?: boolean }) {
  return (
    <RNView style={settingsStyles.row}>
      <RNText style={[settingsStyles.label, wide ? { flex: 1 } : styles.fieldLabel]} numberOfLines={1}>{label}</RNText>
      <RNView style={styles.fieldValue}>
        {extra}
        <RNText style={settingsStyles.detail} selectable>{value}</RNText>
      </RNView>
    </RNView>
  );
}

function Activity({ row }: { row: SecretMeta }) {
  const Theme = useTheme();
  const { rows, error, retry } = useSecretHistory('events', row._id, !isStub(row));
  const events = rows ?? [];
  return (
    <SettingsGroup title="Activity">
      {error && rows === undefined ? (
        <RNView style={settingsStyles.row}>
          <RNText style={[settingsStyles.label, { color: Theme.red, flex: 1 }]}>Not loaded</RNText>
          <TouchableOpacity onPress={retry} hitSlop={{ top: 10, bottom: 10, left: 10, right: 10 }} accessibilityRole="button">
            <RNText style={settingsStyles.detail}>Retry</RNText>
          </TouchableOpacity>
        </RNView>
      ) : events.length === 0 ? (
        <RNView style={settingsStyles.row}>
          <RNText style={settingsStyles.muted}>{rows === undefined && !isStub(row) ? 'Loading' : 'Nothing yet'}</RNText>
        </RNView>
      ) : (
        events.map((e) => (
          <RNView key={e._id} style={styles.event}>
            <RNView style={[styles.dot, { backgroundColor: EVENT_TONE[e.kind] ? Theme[EVENT_TONE[e.kind]!] : Theme.textDim }]} />
            <RNView style={{ flex: 1, gap: 4 }}>
              <RNText style={styles.eventText}>
                {e.actor_name ?? 'Someone'} <RNText style={{ color: Theme.textMuted }}>{EVENT_VERB[e.kind] ?? e.kind}{e.purpose && e.kind === 'read' ? ` · ${e.purpose}` : ''}</RNText>
              </RNText>
              {e.conversation_id || (e.kind === 'approval_requested' && e.decision_short_id) ? (
                <RNView style={styles.why}>
                  {e.conversation_id ? <EntityPill id={e.conversation_id} type="session" /> : null}
                  {e.kind === 'approval_requested' && e.decision_short_id ? <EntityPill id={e.decision_short_id} type="decision" /> : null}
                </RNView>
              ) : null}
            </RNView>
            <RNText style={styles.when}>{formatRelativeTime(e.at)}</RNText>
          </RNView>
        ))
      )}
    </SettingsGroup>
  );
}

const styles = themedStyles((Theme) => StyleSheet.create({
  glyph: {
    width: 26,
    height: 26,
    borderRadius: 7,
    alignItems: 'center',
    justifyContent: 'center',
  },
  when: {
    fontSize: 13,
    color: Theme.textMuted,
  },
  nameLine: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 6,
  },
  chip: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 3,
    maxWidth: 140,
    borderRadius: 5,
    borderWidth: StyleSheet.hairlineWidth,
    borderColor: Theme.borderLight,
    paddingHorizontal: 5,
    paddingVertical: 1,
  },
  chipText: {
    fontSize: 11,
    color: Theme.textMuted,
    flexShrink: 1,
  },
  request: {
    paddingHorizontal: Spacing.lg,
    paddingVertical: 12,
    gap: 8,
  },
  requestHead: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: Spacing.md,
  },
  why: {
    flexDirection: 'row',
    alignItems: 'center',
    flexWrap: 'wrap',
    gap: 6,
  },
  whyText: {
    fontSize: 13,
    color: Theme.textSecondary,
    flexShrink: 1,
  },
  field: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 8,
    backgroundColor: Theme.bgHighlight,
    borderRadius: 8,
    borderWidth: StyleSheet.hairlineWidth,
    borderColor: Theme.borderLight,
    paddingHorizontal: 10,
  },
  input: {
    flex: 1,
    fontSize: 15,
    color: Theme.text,
    paddingVertical: 8,
  },
  saveLine: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 8,
  },
  error: {
    flex: 1,
    fontSize: 12,
  },
  save: {
    borderRadius: 8,
    paddingHorizontal: 16,
    paddingVertical: 8,
  },
  saveText: {
    fontSize: 14,
    fontWeight: '600',
  },
  sheet: {
    flex: 1,
    backgroundColor: Theme.bg,
  },
  sheetHead: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: Spacing.md,
    paddingHorizontal: Spacing.lg,
    paddingTop: Spacing.lg,
    paddingBottom: Spacing.sm,
  },
  sheetTitle: {
    flex: 1,
    fontSize: 17,
    fontWeight: '600',
    color: Theme.text,
  },
  sheetBody: {
    paddingHorizontal: Spacing.lg,
    paddingBottom: Spacing.xxxl,
  },
  fieldLabel: {
    width: 90,
  },
  fieldValue: {
    flex: 1,
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'flex-end',
    flexWrap: 'wrap',
    gap: 6,
  },
  event: {
    flexDirection: 'row',
    alignItems: 'flex-start',
    gap: 10,
    paddingHorizontal: Spacing.lg,
    paddingVertical: 10,
  },
  dot: {
    width: 6,
    height: 6,
    borderRadius: 3,
    marginTop: 7,
  },
  eventText: {
    fontSize: 14,
    color: Theme.text,
  },
}));
