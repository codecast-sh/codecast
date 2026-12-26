// Adding (or editing) a server: its address, and access headers for a
// self-hosted server behind an access proxy. An address (typed, or from a
// codecast://server link) is contacted only when the person presses Check, and
// made the active server only when they press Connect with its host in front
// of them. Connect restarts the app on that server; no other server is signed
// out or touched, so a server signed in before comes back signed in.

import { useEffect, useRef, useState } from 'react';
import { ActivityIndicator, TouchableOpacity, View } from 'react-native';
import { Text, TextInput } from '@/components/Themed';
import { useTheme } from '@/constants/Theme';
import { CONVEX_URL } from '@/lib/convex';
import { DEFAULT_CONVEX_URL } from '@/lib/serverConfig';
import { normalizeServerUrl, sameServer, type ServerProbe } from '@/lib/serverUrl';
import { addRefusal, checkServer, switchServer } from '@/lib/serverSwitch';
import { type AccessHeader, headersForAdd, headersFromRows, sameAccessHeaders, validateAccessHeaders } from '@/lib/accessHeaders';
import { BOOT_ACCESS_HEADERS, storedAccessHeaders } from '@/lib/accessHeadersConfig';
import { type CertDraft, EMPTY_CERT_DRAFT, certCardLine, certChangeOf, checkChoice, draftInfo, effectiveDraft } from '@/lib/clientCert';
import { discardStagedCert, storedClientCertState } from '@/lib/clientCertConfig';
import { AccessHeadersField, type HeaderRow } from '@/components/auth/AccessHeadersField';
import { CertificateField } from '@/components/auth/CertificateField';
import { styles } from './serverStyles';

type Checked = Extract<ServerProbe, { ok: true }> & { headers: AccessHeader[]; cert: CertDraft };

export type ServerFormStart = {
  input: string;
  rows: HeaderRow[];
  /** The server the rows' saved values belong to. */
  savedFor: string | null;
  /** The certificate stored for that server (an edit shows it). */
  cert?: CertDraft;
};

export function ServerForm({ start, onClose }: { start: ServerFormStart; onClose: () => void }) {
  const Theme = useTheme();
  const [input, setInput] = useState(start.input);
  const [rows, setRows] = useState<HeaderRow[]>(start.rows);
  const [checking, setChecking] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [checked, setChecked] = useState<Checked | null>(null);
  const [cert, setCert] = useState<CertDraft>(start.cert ?? EMPTY_CERT_DRAFT);
  // The passphrase prompt of the certificate row is open: Check waits for it, or
  // the form would be replaced by the Connect card and drop the picked file.
  const [certPrompt, setCertPrompt] = useState(false);
  // The build's own server never has a certificate: the row is not offered for it,
  // and a check and a Connect for it carry none.
  const typedTarget = normalizeServerUrl(input);
  const ownServer = typedTarget.ok && sameServer(typedTarget.url, DEFAULT_CONVEX_URL);

  // An identity opened for this form but not connected with leaves memory when the form does.
  const heldHandle = useRef<string | null>(null);
  heldHandle.current = cert.staged?.handle ?? null;
  const connected = useRef(false);
  useEffect(() => () => {
    if (!connected.current && heldHandle.current) discardStagedCert(heldHandle.current);
  }, []);

  const check = async () => {
    if (certPrompt) return;
    const target = normalizeServerUrl(input);
    const keepSaved = !!start.savedFor && target.ok && sameServer(target.url, start.savedFor);
    const typed = validateAccessHeaders(headersFromRows(rows, keepSaved));
    if (!typed.ok) return setError(typed.error);
    // An add shows no saved rows: a server already listed keeps its headers unless new ones are typed.
    const headers = { headers: start.savedFor || !target.ok ? typed.headers : headersForAdd(typed.headers, storedAccessHeaders(target.url)) };
    // The saved certificate and its removal belong to the server the form was opened for.
    const sameAsSaved = !!start.savedFor && target.ok && sameServer(target.url, start.savedFor);
    const effective = ownServer ? EMPTY_CERT_DRAFT : effectiveDraft(cert, sameAsSaved, target.ok ? storedClientCertState(target.url) : null);
    setChecking(true);
    setError(null);
    const probe = await checkServer(input, headers.headers, checkChoice(effective));
    setChecking(false);
    // A lookalike of a server whose sign-in it could read is refused here, before Connect.
    const refusal = probe.ok ? addRefusal(probe.url) : null;
    if (refusal) setError(refusal);
    else if (probe.ok) setChecked({ ...probe, headers: headers.headers, cert: effective });
    else setError(probe.error);
  };

  // A second press while the first is being written does nothing.
  const connecting = useRef(false);
  const connect = async () => {
    if (!checked || connecting.current) return;
    const change = certChangeOf(checked.cert);
    if (sameServer(checked.url, CONVEX_URL) && sameAccessHeaders(checked.headers, BOOT_ACCESS_HEADERS) && !change) return onClose();
    connecting.current = true;
    const switched = await switchServer(checked.url, checked.info?.webOrigin ?? null, checked.headers, checked.info?.serverStamp ?? null, change);
    connecting.current = false;
    // A switch that failed or was refused keeps the staged identity for another
    // press; leaving the form discards it. One that worked has written it, or
    // had no use for it (the build's own server takes none): the native side
    // outlives the restart, so the form lets go of it now either way.
    if (!switched) return;
    connected.current = true;
    if (heldHandle.current) discardStagedCert(heldHandle.current);
  };

  if (checked) {
    const certInfo = draftInfo(checked.cert);
    const certLine = certInfo ? certCardLine(certInfo, Date.now()) : null;
    return (
      <View style={styles.card}>
        <Text style={styles.label}>Connect to</Text>
        <Text style={styles.host} numberOfLines={2} selectable>{checked.host}</Text>
        {checked.compat !== 'ok' && <Text style={styles.warn}>Needs an update</Text>}
        {checked.headers.length > 0 && (
          <Text style={styles.muted} numberOfLines={2}>With {checked.headers.map((h) => h.name).join(', ')}</Text>
        )}
        {certLine && <Text style={certLine.expired ? styles.expired : styles.muted} numberOfLines={2}>{certLine.text}</Text>}
        <View style={styles.actions}>
          <TouchableOpacity onPress={onClose} style={styles.secondary}>
            <Text style={styles.secondaryText}>Cancel</Text>
          </TouchableOpacity>
          <TouchableOpacity onPress={() => void connect()} style={styles.primary} accessibilityLabel={`Connect to ${checked.host}`}>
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
      <CertificateField
        draft={cert}
        onChange={(next) => {
          setCert(next);
          setError(null);
        }}
        disabled={checking}
        offered={!ownServer}
        onPrompt={setCertPrompt}
      />
      {error && <Text style={styles.error}>{error}</Text>}
      <View style={styles.actions}>
        <TouchableOpacity onPress={onClose} style={styles.secondary} disabled={checking}>
          <Text style={styles.secondaryText}>Cancel</Text>
        </TouchableOpacity>
        <TouchableOpacity
          onPress={() => void check()}
          style={[styles.primary, (checking || certPrompt || !input.trim()) && styles.disabled]}
          disabled={checking || certPrompt || !input.trim()}
        >
          {checking ? <ActivityIndicator color="#fff" /> : <Text style={styles.primaryText}>Check</Text>}
        </TouchableOpacity>
      </View>
    </View>
  );
}
