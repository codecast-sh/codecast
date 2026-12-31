import { vaultCard } from "@codecast/shared/contracts";
import React, { useEffect, useRef, useState } from 'react';
import { AppState, TouchableOpacity, View } from 'react-native';
import { useIsFocused } from '@react-navigation/native';
import { api } from '@codecast/convex/convex/_generated/api';
import { withPresence, NOT_CONFIRMED, type SecretMeta, type SecretPayload } from '@codecast/shared/contracts/secrets';
import { useFillingRequest } from '@codecast/web/hooks/useFillingRequest';
import { useHeldSecrets, useSecretsLoaded } from '@codecast/web/hooks/useSyncSecrets';
import { useTheme } from '@/constants/Theme';
import { convex } from '@/lib/convex';
import { confirmPresence } from '@/lib/presence';
import { copyToClipboard } from '@/lib/clipboard';
import { callerTells } from '@/lib/dispatchFailureNotice';
import { Text, TextInput } from './Themed';
import { useInboxStore } from '@codecast/web/store/inboxStore';
import { vaultFailure } from '@codecast/web/components/secrets/vaultModel';
import { vaultOtp } from '@/lib/vaultOtp';
import { RequestCard } from './settings/VaultPage';

export function VaultFence({ code }: { code: string }) {
  const theme = useTheme();
  const focused = useIsFocused();
  const { row, status } = vaultCard(useHeldSecrets(), useSecretsLoaded(), code);
  const { showEditor, onFilling } = useFillingRequest(row);
  if (row && focused && showEditor) {
    return <RequestCard key={row._id} row={row} onFilling={onFilling} />;
  }
  return (
    <View style={{ borderRadius: 12, borderColor: theme.borderLight, borderWidth: 1, backgroundColor: theme.bgAlt, padding: 12 }}>
      <Text style={{ fontWeight: '600' }}>{row?.name ?? 'Vault'}</Text>
      {row && focused && (row.locked || row.status === 'locked')
        ? <AskAccess key={row._id} row={row} />
        : row && !status && focused
        ? <Fields key={row._id + ':' + row.value_updated_at} row={row} />
        : <Text>{status}</Text>}
    </View>
  );
}

type Field = 'Username' | 'Password' | 'Value' | 'Content' | '2FA code';

async function readField(payload: SecretPayload, field: Field) {
  if ('password' in payload || 'username' in payload || 'totp_seed' in payload) {
    if (field === 'Username') return payload.username;
    if (field === 'Password') return payload.password;
    if (field === '2FA code' && payload.totp_seed) {
      const { code, remaining } = await vaultOtp(payload.totp_seed);
      return { code, remaining };
    }
  }
  if (field === 'Value' && 'value' in payload) return payload.value;
  if (field === 'Content' && 'content' in payload) return payload.content;
}

function Fields({ row }: { row: SecretMeta }) {
  const theme = useTheme();
  const [shown, show] = useState<{ field: Field; text: string }>();
  const [busy, setBusy] = useState(false);
  const [feedback, setFeedback] = useState('');
  const mounted = useRef(false);
  const generation = useRef(0);
  const timer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  useEffect(() => {
    mounted.current = true;
    const sub = AppState.addEventListener('change', state => {
      if (state !== 'active') {
        show(undefined);
        generation.current++;
      }
    });
    return () => {
      mounted.current = false;
      sub.remove();
      generation.current++;
      clearTimeout(timer.current);
    };
  }, []);
  const fields: Field[] = row.kind === 'login' ? ['Username', 'Password'] : [row.kind === 'file' ? 'Content' : 'Value'];
  if (row.kind === 'login' && row.has_otp !== false) fields.push('2FA code');

  async function press(field: Field, copy: boolean) {
    setFeedback('');
    if (!copy && shown?.field === field) return show(undefined);
    let current = generation.current;
    setBusy(true);
    try {
      const result = await withPresence(
        () => mounted.current && current === generation.current ? confirmPresence('reveal', row._id) : Promise.resolve(null),
        async grant => {
          if (!mounted.current) return null;
          // A passkey handoff can background the app before the fetch starts.
          current = generation.current;
          return convex.action(api.secrets.reveal, { ref: row._id, grant });
        },
        !!row.touch_id,
      );
      if (!result || result === NOT_CONFIRMED) return setFeedback('Not confirmed');
      if ('error' in result) return setFeedback(result.error);
      const value = await readField(result.payload, field);
      if (current !== generation.current || AppState.currentState !== 'active') return;
      if (value === undefined) return setFeedback(field + ' unavailable');
      const text = typeof value === 'string' ? value : value.code;
      if (copy) {
        await copyToClipboard(text);
        setFeedback(field + ' copied');
      } else {
        show({ field, text });
        clearTimeout(timer.current);
        timer.current = setTimeout(() => show(undefined), typeof value === 'string' ? 45000 : value.remaining * 1000);
      }
    } catch (error) {
      setFeedback(vaultFailure(error).error);
    } finally {
      setBusy(false);
    }
  }
  return <>
    {fields.map(field => (
      <View key={field}>
        <View style={{ flexDirection: 'row', alignItems: 'center', minHeight: 44 }}>
          <Text style={{ flex: 1 }}>{field}</Text>
          {['Reveal', 'Copy'].map(action => {
            const label = action === 'Reveal' && shown?.field === field ? 'Hide' : action;
            return <TouchableOpacity key={action} disabled={busy} accessibilityRole="button" accessibilityLabel={label + ' ' + field}
              style={{ padding: 10 }} onPress={() => void press(field, action === 'Copy')}>
              <Text style={{ color: theme.blue }}>{label}</Text>
            </TouchableOpacity>;
          })}
        </View>
        {shown?.field === field && <Text selectable>{shown.text}</Text>}
      </View>
    ))}
    {!!feedback && <Text accessibilityLiveRegion="polite">{feedback}</Text>}
  </>;
}

function AskAccess({ row }: { row: SecretMeta }) {
  const ask = useInboxStore(s => s.askSecretAccess);
  const theme = useTheme();
  const [why, setWhy] = useState('');
  const [sent, setSent] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  if (sent || row.access_asks?.some(a => a.mine)) return <Text>Access requested</Text>;
  async function submit() {
    if (!why.trim() || busy) return;
    setBusy(true);
    try {
      const res = await ask(row._id, why.trim());
      if (res?.error) setError(res.error);
      else setSent(true);
    } catch (error) {
      // Said under the field it is about, so the root line does not say it too.
      callerTells(error);
      setError(vaultFailure(error).error);
    } finally {
      setBusy(false);
    }
  }
  return <>
    <TextInput placeholder="What it is for" value={why} onChangeText={setWhy} style={{ minHeight: 44 }} />
    <TouchableOpacity accessibilityRole="button" disabled={busy || !why.trim()} onPress={submit} style={{ paddingVertical: 12 }}>
      <Text style={{ color: why.trim() ? theme.blue : theme.textDim }}>Ask for access</Text>
    </TouchableOpacity>
    {!!error && <Text>{error}</Text>}
  </>;
}
