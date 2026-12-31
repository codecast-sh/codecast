// The optional "Certificate" row of the sign-in screen's server form: the client
// identity a self-hosted server's proxy asks for. Add certificate opens the file
// picker, then asks for the passphrase in a secure field; after the import the
// row shows the certificate's name and expiry with Replace and Remove. Only a
// binary that carries the native module shows it at all. The key and the file
// never reach this component: it holds a handle to an identity opened in memory,
// and the passphrase only until the import call starts.

import { useEffect, useRef, useState } from 'react';
import { ActivityIndicator, StyleSheet, TouchableOpacity, View } from 'react-native';
import { Text, TextInput } from '@/components/Themed';
import { BorderRadius, FontSize, Spacing, themedStyles, useTheme } from '@/constants/Theme';
import { optionalNative } from '@/lib/optionalNative';
import { type CertDraft, certExpiry, draftInfo, importFailureOf, importRefusal } from '@/lib/clientCert';
import { clientCertSupported, discardPickedFile, discardStagedCert, stageClientCert } from '@/lib/clientCertConfig';

type Picked = { uri: string; name: string };

// expo-document-picker came after binaries already in the field: those have no
// certificate row either (the native module ships in a later binary still).
function pickFile(): Promise<Picked | null> {
  const picker: typeof import('expo-document-picker') | null = optionalNative(
    'ExpoDocumentPicker',
    // eslint-disable-next-line @typescript-eslint/no-var-requires
    () => require('expo-document-picker'),
  );
  if (!picker) return Promise.resolve(null);
  // The picker already opens the file as a copy in tmp; a second copy in Caches
  // would leave a private key the app never deletes, so it makes none.
  return picker
    .getDocumentAsync({ type: '*/*', copyToCacheDirectory: false, multiple: false })
    .then((result) => (result.canceled || !result.assets[0] ? null : { uri: result.assets[0].uri, name: result.assets[0].name }))
    .catch(() => null);
}

export function CertificateField({ draft, onChange, disabled, offered = true, onPrompt }: {
  draft: CertDraft;
  onChange: (draft: CertDraft) => void;
  disabled?: boolean;
  /** False for an address that can never hold a certificate (the build's own
   *  server): the row is not drawn. A passphrase prompt already open stays until it is done with. */
  offered?: boolean;
  /** Told when the passphrase prompt opens and when it closes: the form holds
   *  Check while it is open, so the picked file is never dropped by a Check. */
  onPrompt?: (open: boolean) => void;
}) {
  const Theme = useTheme();
  const [supported] = useState(clientCertSupported);
  const [picked, setPicked] = useState<Picked | null>(null);
  const [passphrase, setPassphrase] = useState('');
  const [error, setError] = useState<string | null>(null);
  const [importing, setImporting] = useState(false);
  const pickedRef = useRef<Picked | null>(null);
  pickedRef.current = picked;

  const promptOpen = picked !== null;
  const told = useRef(onPrompt);
  told.current = onPrompt;
  useEffect(() => {
    told.current?.(promptOpen);
  }, [promptOpen]);
  useEffect(() => () => told.current?.(false), []);

  // The picker's copy of the file holds a private key: it goes with the prompt
  // (import, cancel, replace or leaving the form). A pick or an import
  // still running when the form goes has no one left to go to, so it is dropped.
  const left = useRef(false);
  useEffect(() => {
    left.current = false;
    return () => {
      left.current = true;
      if (pickedRef.current) discardPickedFile(pickedRef.current.uri);
    };
  }, []);

  if (!supported || (!offered && !picked)) return null;

  const info = draftInfo(draft);
  const expiry = info ? certExpiry(info, Date.now()) : null;

  const choose = async () => {
    setError(null);
    const file = await pickFile();
    if (!file) return;
    if (left.current) {
      discardPickedFile(file.uri);
      return;
    }
    if (picked) discardPickedFile(picked.uri);
    setPicked(file);
    setPassphrase('');
  };

  const cancelPrompt = () => {
    if (picked) discardPickedFile(picked.uri);
    setPicked(null);
    setPassphrase('');
    setError(null);
  };

  const run = async () => {
    if (!picked || importing) return;
    // The passphrase leaves this component's state before the import starts.
    const typed = passphrase;
    setPassphrase('');
    setImporting(true);
    setError(null);
    try {
      const result = await stageClientCert(picked.uri, typed);
      if (left.current) {
        discardStagedCert(result.handle);
        return;
      }
      if (draft.staged) discardStagedCert(draft.staged.handle);
      discardPickedFile(picked.uri);
      setPicked(null);
      onChange({ ...draft, staged: result, removed: false });
    } catch (err) {
      setError(importRefusal(importFailureOf(err)));
    } finally {
      setImporting(false);
    }
  };

  const remove = () => {
    if (draft.staged) discardStagedCert(draft.staged.handle);
    onChange({ ...draft, staged: null, removed: draft.saved !== null || !!draft.locked });
  };

  if (picked) {
    return (
      <View style={styles.wrap}>
        <Text style={styles.label} numberOfLines={1} adjustsFontSizeToFit minimumFontScale={0.5}>Certificate</Text>
        <Text style={styles.name} numberOfLines={2}>{picked.name}</Text>
        <TextInput
          style={styles.input}
          placeholder="Passphrase"
          placeholderTextColor={Theme.inputPlaceholder}
          value={passphrase}
          onChangeText={(v) => {
            setPassphrase(v);
            setError(null);
          }}
          secureTextEntry
          autoCapitalize="none"
          autoCorrect={false}
          spellCheck={false}
          autoComplete="off"
          textContentType="none"
          autoFocus
          returnKeyType="done"
          onSubmitEditing={() => void run()}
          editable={!importing && !disabled}
          accessibilityLabel="Certificate passphrase"
        />
        {error && <Text style={styles.error} accessibilityLiveRegion="polite">{error}</Text>}
        <Text style={styles.muted}>Import or cancel before checking the server</Text>
        <View style={styles.actions}>
          <TouchableOpacity onPress={cancelPrompt} disabled={importing} hitSlop={8} style={styles.action} accessibilityRole="button" accessibilityLabel="Cancel certificate import">
            <Text style={styles.actionText}>Cancel</Text>
          </TouchableOpacity>
          <TouchableOpacity onPress={() => void run()} disabled={importing || disabled} hitSlop={8} style={styles.action} accessibilityRole="button" accessibilityLabel="Import certificate">
            {importing ? <ActivityIndicator color={Theme.textMuted} /> : <Text style={styles.actionStrong}>Import</Text>}
          </TouchableOpacity>
        </View>
      </View>
    );
  }

  if ((!info || !expiry) && draft.locked && !draft.removed) {
    // Stored, but unreadable until the phone is unlocked: shown as stored, never as none.
    return (
      <View style={styles.wrap}>
        <Text style={styles.label} numberOfLines={1} adjustsFontSizeToFit minimumFontScale={0.5}>Certificate</Text>
        <View style={styles.row}>
          <View style={styles.text} accessible accessibilityLabel="Certificate saved, locked until the phone is unlocked">
            <Text style={styles.muted} numberOfLines={2}>Locked</Text>
          </View>
          <View style={styles.actions}>
            <TouchableOpacity onPress={() => void choose()} disabled={disabled} hitSlop={8} style={styles.action} accessibilityRole="button" accessibilityLabel="Replace saved certificate">
              <Text style={styles.actionText}>Replace</Text>
            </TouchableOpacity>
            <TouchableOpacity onPress={remove} disabled={disabled} hitSlop={8} style={styles.action} accessibilityRole="button" accessibilityLabel="Remove saved certificate">
              <Text style={styles.actionText}>Remove</Text>
            </TouchableOpacity>
          </View>
        </View>
        {error && <Text style={styles.error}>{error}</Text>}
      </View>
    );
  }

  if (!info || !expiry) {
    return (
      <TouchableOpacity onPress={() => void choose()} disabled={disabled} hitSlop={8} style={styles.addRow} accessibilityRole="button" accessibilityLabel="Add certificate">
        <Text style={styles.addText}>Add certificate</Text>
      </TouchableOpacity>
    );
  }

  return (
    <View style={styles.wrap}>
      <Text style={styles.label} numberOfLines={1} adjustsFontSizeToFit minimumFontScale={0.5}>Certificate</Text>
      <View style={styles.row}>
        <View style={styles.text} accessible accessibilityLabel={`Certificate ${info.subject}, ${expiry.expired ? 'expired' : expiry.text}`}>
          <Text style={styles.name} numberOfLines={2}>{info.subject}</Text>
          <Text style={expiry.expired ? styles.expired : styles.muted} numberOfLines={2}>{expiry.text}</Text>
        </View>
        <View style={styles.actions}>
          <TouchableOpacity onPress={() => void choose()} disabled={disabled} hitSlop={8} style={styles.action} accessibilityRole="button" accessibilityLabel={`Replace certificate ${info.subject}`}>
            <Text style={styles.actionText}>Replace</Text>
          </TouchableOpacity>
          <TouchableOpacity onPress={remove} disabled={disabled} hitSlop={8} style={styles.action} accessibilityRole="button" accessibilityLabel={`Remove certificate ${info.subject}`}>
            <Text style={styles.actionText}>Remove</Text>
          </TouchableOpacity>
        </View>
      </View>
      {error && <Text style={styles.error}>{error}</Text>}
    </View>
  );
}

const styles = themedStyles((Theme) => StyleSheet.create({
  wrap: {
    gap: Spacing.xs,
  },
  label: {
    fontSize: FontSize.sm,
    fontWeight: '600',
    color: Theme.textMuted,
    textTransform: 'uppercase',
    letterSpacing: 0.5,
    marginTop: Spacing.xs,
  },
  row: {
    flexDirection: 'row',
    flexWrap: 'wrap',
    alignItems: 'center',
    justifyContent: 'space-between',
    gap: Spacing.sm,
  },
  text: {
    flexGrow: 1,
    flexShrink: 1,
    flexBasis: 140,
    gap: 2,
  },
  name: {
    fontSize: FontSize.md,
    fontWeight: '600',
    color: Theme.text,
  },
  muted: {
    fontSize: FontSize.sm,
    color: Theme.textMuted,
  },
  expired: {
    fontSize: FontSize.sm,
    fontWeight: '600',
    color: Theme.red,
  },
  input: {
    backgroundColor: Theme.inputBg,
    borderWidth: 1,
    borderColor: Theme.inputBorder,
    borderRadius: BorderRadius.md,
    paddingHorizontal: Spacing.md,
    paddingVertical: Spacing.sm,
    fontSize: FontSize.sm,
    color: Theme.text,
  },
  error: {
    fontSize: FontSize.sm,
    color: Theme.red,
  },
  actions: {
    flexDirection: 'row',
    flexWrap: 'wrap',
    justifyContent: 'flex-end',
    gap: Spacing.md,
  },
  action: {
    minHeight: 44,
    minWidth: 44,
    justifyContent: 'center',
    alignItems: 'center',
  },
  actionText: {
    fontSize: FontSize.sm,
    color: Theme.textMuted,
    textDecorationLine: 'underline',
  },
  actionStrong: {
    fontSize: FontSize.sm,
    fontWeight: '700',
    color: Theme.accentAmber,
  },
  addRow: {
    alignSelf: 'flex-start',
    paddingVertical: Spacing.xs,
  },
  addText: {
    color: Theme.textMuted,
    fontSize: FontSize.sm,
    textDecorationLine: 'underline',
  },
}));
