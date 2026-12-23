import { vaultCard } from "@codecast/shared/contracts";
import React, { useEffect, useRef, useState } from 'react';
import { AppState, TouchableOpacity, View } from 'react-native';
import { useIsFocused } from '@react-navigation/native';
import { api } from '@codecast/convex/convex/_generated/api';
import { totp, type SecretMeta, type SecretPayload } from '@codecast/shared/contracts/secrets';
import { useHeldSecrets, useSecretsLoaded } from '@codecast/web/hooks/useSyncSecrets';
import { useTheme } from '@/constants/Theme';
import { convex } from '@/lib/convex';
import { confirmPresence } from '@/lib/presence';
import { copyToClipboard } from '@/lib/clipboard';
import { Text } from './Themed';

export function VaultFence({ code }: { code: string }) {
  const theme = useTheme();
  const focused = useIsFocused();
  const { row, status } = vaultCard(useHeldSecrets(), useSecretsLoaded(), code);
  return (
    <View style={{ borderRadius: 12, borderColor: theme.borderLight, borderWidth: 1, backgroundColor: theme.bgAlt, padding: 12 }}>
      <Text style={{ fontWeight: '600' }}>{row?.name ?? 'Vault'}</Text>
      {row && !status && focused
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
      const { code, remaining } = await totp(payload.totp_seed);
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
  const generation = useRef(0);
  const timer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  useEffect(() => {
    const sub = AppState.addEventListener('change', state => {
      if (state !== 'active') {
        show(undefined);
        if (state === 'background') generation.current++;
      }
    });
    return () => {
      sub.remove();
      generation.current++;
      clearTimeout(timer.current);
    };
  }, []);
  const fields: Field[] = row.kind === 'login' ? ['Username', 'Password'] : [row.kind === 'file' ? 'Content' : 'Value'];
  if (row.kind === 'login' && row.has_otp && globalThis.crypto?.subtle) fields.push('2FA code');

  async function press(field: Field, copy: boolean) {
    setFeedback('');
    if (!copy && shown?.field === field) return show(undefined);
    const current = generation.current;
    setBusy(true);
    try {
      const grant = row.touch_id ? await confirmPresence('reveal', row._id) : undefined;
      if (grant === null || current !== generation.current) return;
      const result = await convex.action(api.secrets.reveal, { ref: row._id, grant });
      if ('error' in result) throw new Error();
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
    } catch {
      setFeedback('Couldn’t ' + (copy ? 'copy' : 'reveal') + ' this field');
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
