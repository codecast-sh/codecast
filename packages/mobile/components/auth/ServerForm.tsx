// Adding (or editing) a server: its address, and access headers for a
// self-hosted server behind an access proxy. An address (typed, or from a
// codecast://server link) is contacted only when the person presses Check, and
// made the active server only when they press Connect with its host in front
// of them. Connect restarts the app on that server; no other server is signed
// out or touched, so a server signed in before comes back signed in.

import { useState } from 'react';
import { ActivityIndicator, TouchableOpacity, View } from 'react-native';
import { Text, TextInput } from '@/components/Themed';
import { useTheme } from '@/constants/Theme';
import { CONVEX_URL } from '@/lib/convex';
import { normalizeServerUrl, sameServer, type ServerProbe } from '@/lib/serverUrl';
import { addRefusal, checkServer, switchServer } from '@/lib/serverSwitch';
import { type AccessHeader, headersForAdd, headersFromRows, sameAccessHeaders, validateAccessHeaders } from '@/lib/accessHeaders';
import { BOOT_ACCESS_HEADERS, storedAccessHeaders } from '@/lib/accessHeadersConfig';
import { AccessHeadersField, type HeaderRow } from '@/components/auth/AccessHeadersField';
import { styles } from './serverStyles';

type Checked = Extract<ServerProbe, { ok: true }> & { headers: AccessHeader[] };

export type ServerFormStart = {
  input: string;
  rows: HeaderRow[];
  /** The server the rows' saved values belong to. */
  savedFor: string | null;
};

export function ServerForm({ start, onClose }: { start: ServerFormStart; onClose: () => void }) {
  const Theme = useTheme();
  const [input, setInput] = useState(start.input);
  const [rows, setRows] = useState<HeaderRow[]>(start.rows);
  const [checking, setChecking] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [checked, setChecked] = useState<Checked | null>(null);

  const check = async () => {
    const target = normalizeServerUrl(input);
    const keepSaved = !!start.savedFor && target.ok && sameServer(target.url, start.savedFor);
    const typed = validateAccessHeaders(headersFromRows(rows, keepSaved));
    if (!typed.ok) return setError(typed.error);
    // An add shows no saved rows: a server already listed keeps its headers unless new ones are typed.
    const headers = { headers: start.savedFor || !target.ok ? typed.headers : headersForAdd(typed.headers, storedAccessHeaders(target.url)) };
    setChecking(true);
    setError(null);
    const probe = await checkServer(input, headers.headers);
    setChecking(false);
    // A lookalike of a server whose sign-in it could read is refused here, before Connect.
    const refusal = probe.ok ? addRefusal(probe.url) : null;
    if (refusal) setError(refusal);
    else if (probe.ok) setChecked({ ...probe, headers: headers.headers });
    else setError(probe.error);
  };

  const connect = () => {
    if (!checked) return;
    if (sameServer(checked.url, CONVEX_URL) && sameAccessHeaders(checked.headers, BOOT_ACCESS_HEADERS)) return onClose();
    void switchServer(checked.url, checked.info?.webOrigin ?? null, checked.headers, checked.info?.serverStamp ?? null);
  };

  if (checked) {
    return (
      <View style={styles.card}>
        <Text style={styles.label}>Connect to</Text>
        <Text style={styles.host} numberOfLines={2} selectable>{checked.host}</Text>
        {checked.compat !== 'ok' && <Text style={styles.warn}>Needs an update</Text>}
        {checked.headers.length > 0 && (
          <Text style={styles.muted} numberOfLines={2}>With {checked.headers.map((h) => h.name).join(', ')}</Text>
        )}
        <View style={styles.actions}>
          <TouchableOpacity onPress={onClose} style={styles.secondary}>
            <Text style={styles.secondaryText}>Cancel</Text>
          </TouchableOpacity>
          <TouchableOpacity onPress={connect} style={styles.primary} accessibilityLabel={`Connect to ${checked.host}`}>
            <Text style={styles.primaryText}>Connect</Text>
          </TouchableOpacity>
        </View>
      </View>
    );
  }

  return (
    <View style={styles.card}>
      <Text style={styles.label}>Server address</Text>
      <TextInput
        style={styles.input}
        placeholder="https://convex.example.com"
        placeholderTextColor={Theme.inputPlaceholder}
        value={input}
        onChangeText={(v) => {
          setInput(v);
          setError(null);
        }}
        autoCapitalize="none"
        autoCorrect={false}
        keyboardType="url"
        textContentType="URL"
        returnKeyType="go"
        onSubmitEditing={() => void check()}
        editable={!checking}
      />
      <AccessHeadersField
        rows={rows}
        onChange={(next) => {
          setRows(next);
          setError(null);
        }}
        disabled={checking}
      />
      {error && <Text style={styles.error}>{error}</Text>}
      <View style={styles.actions}>
        <TouchableOpacity onPress={onClose} style={styles.secondary} disabled={checking}>
          <Text style={styles.secondaryText}>Cancel</Text>
        </TouchableOpacity>
        <TouchableOpacity
          onPress={() => void check()}
          style={[styles.primary, (checking || !input.trim()) && styles.disabled]}
          disabled={checking || !input.trim()}
        >
          {checking ? <ActivityIndicator color="#fff" /> : <Text style={styles.primaryText}>Check</Text>}
        </TouchableOpacity>
      </View>
    </View>
  );
}
