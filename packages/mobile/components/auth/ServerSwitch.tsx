// The sign-in screen's server choice: which server this phone signs in to,
// "Use another server" to point it at a self-hosted one, and the way back to
// codecast.sh. An address (typed, or from a codecast://server link) is
// contacted only when the person presses Check, and switched to only when
// they press Connect with its host in front of them. Switching restarts the
// app on the new server, signed out. A self-hosted server behind an access
// proxy also takes access headers here; a link never carries them.

import { useEffect, useState } from 'react';
import { ActivityIndicator, StyleSheet, TouchableOpacity, View } from 'react-native';
import { useAuth } from '@/lib/auth';
import { Text, TextInput } from '@/components/Themed';
import { BorderRadius, FontSize, Spacing, themedStyles, useTheme } from '@/constants/Theme';
import { CONVEX_URL, IS_CUSTOM_SERVER } from '@/lib/convex';
import { appAlert } from '@/lib/popups';
import { setPendingServerLink, usePendingServerLink } from '@/lib/pendingServerLink';
import { hostOf, normalizeServerUrl, sameServer, type ServerProbe } from '@/lib/serverUrl';
import { checkServer, switchServer } from '@/lib/serverSwitch';
import { type AccessHeader, headersFromRows, sameAccessHeaders, validateAccessHeaders } from '@/lib/accessHeaders';
import { BOOT_ACCESS_HEADERS, storedAccessHeaders } from '@/lib/accessHeadersConfig';
import { AccessHeadersField, type HeaderRow } from '@/components/auth/AccessHeadersField';

type Checked = Extract<ServerProbe, { ok: true }> & { headers: AccessHeader[] };

export function ServerSwitch() {
  const Theme = useTheme();
  const { isAuthenticated, isLoading } = useAuth();
  const pending = usePendingServerLink();
  const [open, setOpen] = useState(false);
  const [input, setInput] = useState('');
  const [checking, setChecking] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [checked, setChecked] = useState<Checked | null>(null);
  const [rows, setRows] = useState<HeaderRow[]>([]);
  // The server the rows' saved values belong to.
  const [savedFor, setSavedFor] = useState<string | null>(null);

  // A codecast://server link fills the form only once this screen really is
  // signed out. While authenticated, RealAuthGate is about to replace this
  // route and lib/serverSwitch offers sign-out; the pending link must survive
  // both that unmount and the next login screen's mount.
  useEffect(() => {
    if (!pending || isLoading || isAuthenticated) return;
    setInput(pending);
    setRows([]);
    setSavedFor(null);
    setChecked(null);
    setError(null);
    setOpen(true);
    setPendingServerLink(null);
  }, [pending, isAuthenticated, isLoading]);

  const close = () => {
    setOpen(false);
    setChecked(null);
    setError(null);
    setRows([]);
    setSavedFor(null);
  };

  // Edit the current server: its address and saved header names, values hidden.
  const edit = () => {
    setInput(CONVEX_URL);
    setRows(storedAccessHeaders(CONVEX_URL).map((h) => ({ name: h.name, value: '', saved: h.value })));
    setSavedFor(CONVEX_URL);
    setOpen(true);
  };

  const check = async () => {
    const target = normalizeServerUrl(input);
    const keepSaved = !!savedFor && target.ok && sameServer(target.url, savedFor);
    const headers = validateAccessHeaders(headersFromRows(rows, keepSaved));
    if (!headers.ok) return setError(headers.error);
    setChecking(true);
    setError(null);
    const probe = await checkServer(input, headers.headers);
    setChecking(false);
    if (probe.ok) setChecked({ ...probe, headers: headers.headers });
    else setError(probe.error);
  };

  const connect = () => {
    if (!checked) return;
    if (sameServer(checked.url, CONVEX_URL) && sameAccessHeaders(checked.headers, BOOT_ACCESS_HEADERS)) return close();
    void switchServer(checked.url, checked.info?.webOrigin ?? null, checked.headers);
  };

  const backToDefault = () =>
    appAlert('Use codecast.sh?', `The app restarts on codecast.sh instead of ${hostOf(CONVEX_URL)}.`, [
      { text: 'Cancel', style: 'cancel' },
      { text: 'Switch', onPress: () => void switchServer(null, null) },
    ]);

  if (!open) {
    return (
      <View style={styles.row}>
        {IS_CUSTOM_SERVER ? (
          <>
            <Text style={styles.muted} numberOfLines={1}>Server {hostOf(CONVEX_URL)}</Text>
            <TouchableOpacity onPress={edit} hitSlop={8} accessibilityLabel="Edit server and access headers">
              <Text style={styles.link}>Edit</Text>
            </TouchableOpacity>
            <TouchableOpacity onPress={backToDefault} hitSlop={8}>
              <Text style={styles.link}>Use codecast.sh</Text>
            </TouchableOpacity>
          </>
        ) : (
          <TouchableOpacity onPress={() => setOpen(true)} hitSlop={8}>
            <Text style={styles.mutedLink}>Use another server</Text>
          </TouchableOpacity>
        )}
      </View>
    );
  }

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
          <TouchableOpacity onPress={close} style={styles.secondary}>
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
        <TouchableOpacity onPress={close} style={styles.secondary} disabled={checking}>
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

const styles = themedStyles((Theme) => StyleSheet.create({
  row: {
    flexDirection: 'row',
    justifyContent: 'center',
    alignItems: 'center',
    gap: Spacing.md,
    marginTop: Spacing.xl,
  },
  muted: {
    color: Theme.textMuted,
    fontSize: FontSize.sm,
    flexShrink: 1,
  },
  mutedLink: {
    color: Theme.textMuted,
    fontSize: FontSize.sm,
    textDecorationLine: 'underline',
  },
  link: {
    color: Theme.accentAmber,
    fontSize: FontSize.sm,
    fontWeight: '600',
  },
  card: {
    marginTop: Spacing.xl,
    padding: Spacing.lg,
    borderRadius: BorderRadius.lg,
    borderWidth: 1,
    borderColor: Theme.borderLight,
    backgroundColor: Theme.bgAlt,
    gap: Spacing.sm,
  },
  label: {
    fontSize: FontSize.sm,
    fontWeight: '600',
    color: Theme.textMuted,
    textTransform: 'uppercase',
    letterSpacing: 0.5,
  },
  host: {
    fontSize: FontSize.lg,
    fontWeight: '700',
    color: Theme.text,
  },
  warn: {
    fontSize: FontSize.sm,
    fontWeight: '600',
    color: Theme.accentAmber,
  },
  input: {
    backgroundColor: Theme.inputBg,
    borderWidth: 1,
    borderColor: Theme.inputBorder,
    borderRadius: BorderRadius.lg,
    paddingHorizontal: Spacing.lg,
    paddingVertical: Spacing.md,
    fontSize: FontSize.md,
    color: Theme.text,
  },
  error: {
    fontSize: FontSize.sm,
    color: Theme.red,
  },
  actions: {
    flexDirection: 'row',
    justifyContent: 'flex-end',
    gap: Spacing.md,
    marginTop: Spacing.xs,
  },
  secondary: {
    paddingVertical: Spacing.sm,
    paddingHorizontal: Spacing.md,
    justifyContent: 'center',
  },
  secondaryText: {
    color: Theme.textMuted,
    fontSize: FontSize.md,
  },
  primary: {
    backgroundColor: Theme.accentAmber,
    paddingVertical: Spacing.sm,
    paddingHorizontal: Spacing.lg,
    borderRadius: BorderRadius.md,
    minWidth: 96,
    alignItems: 'center',
    justifyContent: 'center',
  },
  primaryText: {
    color: '#fff',
    fontSize: FontSize.md,
    fontWeight: '700',
  },
  disabled: {
    opacity: 0.5,
  },
}));
