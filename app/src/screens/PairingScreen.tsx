import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { ActivityIndicator, Keyboard, Pressable, ScrollView, StyleSheet, Text, TextInput, View } from 'react-native';
import { useSafeAreaInsets } from 'react-native-safe-area-context';
import { CryptoDigestAlgorithm, digestStringAsync, getRandomBytesAsync } from 'expo-crypto';
import { fetch } from 'expo/fetch';
import { PERSONAL_MESH_HOSTS } from '../config/env';
import { createAcervoClient } from '../library/acervo';
import { useLibrary } from '../library/provider';
import { createSubsonicClient, normalizeBaseUrl, type SubsonicAuth } from '../library/opensubsonic';
import { useRouter } from '../nav/router';
import { ackSuiteClaim, pair, PINNING_AVAILABLE } from '../pairing/client';
import { formatCode } from '../pairing/code';
import { checkServerHealth, healthLabel, SERVER_NAME, type ServerHealth } from '../pairing/health';
import { discover, type DiscoveredService } from '../pairing/discovery';
import { describeManualUrl, parseInvite } from '../pairing/invite';
import { normalizeFingerprint, type RouteClassification } from '../pairing/routes';
import { QrScanner } from '../pairing/QrScanner';
import { usePaletteFor } from '../ui/cover';
import { confirmDialog } from '../ui/dialog';
import { SarauIcon } from '../ui/icons';
import { Screen, TopBar } from '../ui/screen';
import { hapticSuccess, hapticWarning } from '../vendor/vitrola/haptics';
import { Action, Panel, usePalette } from '../vendor/vitrola/primitives';

type Phase = { kind: 'idle' } | { kind: 'requesting' } | { kind: 'waiting'; code: string; server: string } | { kind: 'done'; message: string } | { kind: 'error'; message: string };

const POLICY_TEXT: Record<RouteClassification['policy'], string> = {
  'system-tls': 'TLS do sistema (certificado válido do domínio)',
  'pinned-lan-fingerprint': 'Rede local: exige fingerprint (fp) do certificado',
};

/**
 * Pareamento (docs/pairing-protocol.md): QR + código de 6 dígitos em primeiro plano, servidores
 * descobertos na malha logo abaixo e configuração manual escondida em "Avançado".
 */
export function PairingScreen() {
  const theme = usePalette();
  const insets = useSafeAreaInsets();
  const library = useLibrary();
  const { intent, consume, route } = useRouter();
  const palette = usePaletteFor('sarau-pareamento');
  const [scanning, setScanning] = useState(false);
  const [link, setLink] = useState('');
  const [phase, setPhase] = useState<Phase>({ kind: 'idle' });
  const [found, setFound] = useState<DiscoveredService[] | null>(null);
  const [advanced, setAdvanced] = useState(false);
  const attempt = useRef<AbortController | null>(null);
  const discovery = useRef(0);

  useEffect(() => () => attempt.current?.abort(), []);
  useEffect(() => {
    if (route === 'pairing' && intent?.kind === 'pair') {
      attempt.current?.abort();
      attempt.current = null;
      setScanning(false);
      setLink(intent.uri);
      setPhase({ kind: 'idle' });
      consume();
    }
  }, [intent, consume, route]);

  const hosts = useMemo(() => {
    const list = [...PERSONAL_MESH_HOSTS];
    if (library.meshHost) list.push(library.meshHost);
    if (library.vitrola) list.push(new URL(library.vitrola.baseUrl).origin);
    if (library.server) list.push(library.server.baseUrl);
    return list;
  }, [library.meshHost, library.vitrola, library.server]);

  const runDiscovery = useCallback(async () => {
    const revision = ++discovery.current;
    setFound(null);
    const fetcher = (url: string, init?: { signal?: AbortSignal }) => fetch(url, { signal: init?.signal, redirect: 'error' });
    const [v, s] = await Promise.all([discover(hosts, 'vitrola', fetcher), discover(hosts, 'sarau', fetcher)]);
    if (discovery.current === revision) setFound([...s, ...v]);
  }, [hosts]);
  useEffect(() => {
    if (library.ready && !library.demo && route === 'pairing') void runDiscovery();
    return () => { discovery.current++; };
  }, [library.ready, library.demo, route, runDiscovery]);
  useEffect(() => {
    if (route === 'pairing') return;
    attempt.current?.abort();
    attempt.current = null;
    setScanning(false);
    setPhase({ kind: 'idle' });
  }, [route]);

  const start = useCallback(async (raw: string) => {
    if (library.demo || attempt.current) return;
    const invite = parseInvite(raw);
    if (!invite) {
      setPhase({ kind: 'error', message: `Convite inválido. Leia o QR mostrado no Vitrola ou no ${SERVER_NAME}, ou cole o link do convite.` });
      return;
    }
    Keyboard.dismiss();
    const controller = new AbortController();
    attempt.current = controller;
    setPhase({ kind: 'requesting' });
    try {
      const result = await pair(invite, code => {
        if (!controller.signal.aborted) setPhase({ kind: 'waiting', code, server: invite.name });
      }, controller.signal);
      if (controller.signal.aborted) return;
      if (result.dialect === 'vitrola') {
        await library.saveVitrola({ name: invite.name, baseUrl: `${result.origin}/paired`, auth: { kind: 'apiKey', apiKey: result.apiKey }, pairedAt: Date.now() });
      } else if (invite.dialect === 'suite-v2' && invite.scheme === 'vitrola') {
        // QR canônico v2 emitido pelo Vitrola: o token do aparelho vale como chave OpenSubsonic.
        await library.saveVitrola({ name: invite.name, baseUrl: result.baseUrl, auth: { kind: 'apiKey', apiKey: result.token }, pairedAt: Date.now() });
        void ackSuiteClaim(result.baseUrl, result.requestId, invite.secret);
      } else {
        await library.saveServer({ name: invite.name, baseUrl: result.baseUrl, token: result.token, fp: result.fp, role: result.role, deviceId: result.deviceId, pairedAt: Date.now() });
        void ackSuiteClaim(result.baseUrl, result.requestId, invite.secret);
      }
      if (controller.signal.aborted) return;
      hapticSuccess();
      setLink('');
      setPhase({ kind: 'done', message: `${invite.name} pareado.` });
    } catch (error) {
      if (controller.signal.aborted) return;
      hapticWarning();
      setPhase({ kind: 'error', message: error instanceof Error ? error.message : 'Falha no pareamento.' });
    } finally {
      if (attempt.current === controller) attempt.current = null;
    }
  }, [library]);

  const cancel = () => {
    attempt.current?.abort();
    attempt.current = null;
    setPhase({ kind: 'idle' });
  };

  const busy = phase.kind === 'requesting' || phase.kind === 'waiting';
  return (
    <Screen palette={palette}>
      <TopBar title="Conexões" subtitle={`Vitrola e ${SERVER_NAME}`} />
      <ScrollView keyboardShouldPersistTaps="handled" keyboardDismissMode="on-drag" contentContainerStyle={[styles.content, { paddingBottom: insets.bottom + 32, paddingLeft: insets.left + 16, paddingRight: insets.right + 16 }]}>
        {library.demo ? (
          <Panel><Text style={[styles.body, { color: theme.ink }]}>Esta demonstração usa uma biblioteca de exemplo.</Text></Panel>
        ) : <>
        <Panel>
          <Text accessibilityRole="header" style={[styles.heading, { color: theme.ink }]}>Parear com QR Code</Text>
          <Text style={[styles.body, { color: theme.muted }]}>
            No Vitrola ou no {SERVER_NAME}, gere um convite de pareamento. Leia o QR aqui e confira se o código de 6 dígitos é o mesmo nas duas telas.
          </Text>
          <Action label="Ler QR Code" icon="qr" onPress={() => setScanning(true)} disabled={busy || library.demo} />
          <TextInput value={link} onChangeText={value => { setLink(value); if (phase.kind === 'error') setPhase({ kind: 'idle' }); }}
            placeholder="Cole o link do convite" placeholderTextColor={theme.muted} autoCapitalize="none" autoCorrect={false}
            accessibilityLabel="Link do convite" keyboardType="url" returnKeyType="go" onSubmitEditing={() => { if (link.trim()) void start(link); }}
            style={[styles.input, { color: theme.ink, borderColor: theme.border, backgroundColor: theme.elevated }]} editable={!busy} />
          {link.trim() ? <Action label="Parear com este convite" onPress={() => void start(link)} disabled={busy} secondary /> : null}
          <PhaseView phase={phase} onCancel={cancel} />
        </Panel>

        <Panel>
          <View style={styles.rowBetween}>
            <Text accessibilityRole="header" style={[styles.heading, { color: theme.ink }]}>Na sua malha</Text>
            <Pressable accessibilityRole="button" accessibilityLabel="Procurar de novo" accessibilityState={{ disabled: found === null }}
              disabled={found === null} onPress={() => void runDiscovery()} style={styles.iconHit}>
              <SarauIcon name="refresh" color={found === null ? theme.muted : theme.ink} />
            </Pressable>
          </View>
          {found === null ? <View style={styles.discoveryBusy}>
            <ActivityIndicator color={theme.accent} accessible={false} />
            <Text accessibilityLiveRegion="polite" style={[styles.body, { color: theme.muted }]}>Procurando servidores…</Text>
          </View> : found.length === 0 ? (
            <Text accessibilityLiveRegion="polite" style={[styles.body, { color: theme.muted }]}>
              {hosts.length ? 'Nenhum servidor respondeu. Confira se o Tailscale/Headscale está ligado neste aparelho.' : 'Sem hosts conhecidos ainda. Leia um QR, ou informe o host da malha em Avançado.'}
            </Text>
          ) : found.map(service => (
            <View key={service.baseUrl} style={[styles.service, { borderColor: theme.border }]} accessible accessibilityLabel={`${service.manifest.displayName ?? service.app}, ${service.route.hostname}`}>
              <SarauIcon name="server" color={theme.accent} />
              <View style={styles.flex1}>
                <Text style={{ color: theme.ink, fontWeight: '800' }}>{service.manifest.displayName ?? service.app} {service.manifest.version ?? ''}</Text>
                <Text style={{ color: theme.muted, fontSize: 12 }} numberOfLines={1}>{service.route.hostname}:{service.route.port} · {service.latencyMs} ms</Text>
                <Text style={{ color: theme.muted, fontSize: 12 }}>Gere o convite nesse servidor e leia o QR acima.</Text>
              </View>
            </View>
          ))}
        </Panel>

        <Pressable accessibilityRole="button" accessibilityState={{ expanded: advanced }} onPress={() => setAdvanced(v => !v)} style={styles.advancedToggle}>
          <Text style={{ color: theme.ink, fontWeight: '800', fontSize: 15 }}>Avançado</Text>
          <SarauIcon name={advanced ? 'chevronUp' : 'chevronDown'} color={theme.ink} size={16} />
        </Pressable>
        {advanced ? <Advanced disabled={busy} /> : null}

        <Connections />
        </>}
      </ScrollView>
      <QrScanner visible={scanning && route === 'pairing'} onClose={() => setScanning(false)} onScan={data => { setScanning(false); setLink(data); void start(data); }} />
    </Screen>
  );
}

function PhaseView({ phase, onCancel }: { phase: Phase; onCancel: () => void }) {
  const theme = usePalette();
  if (phase.kind === 'idle') return null;
  if (phase.kind === 'requesting') return <View style={styles.rowBetween}><ActivityIndicator color={theme.accent} /><Text style={{ color: theme.muted, flex: 1 }}>Enviando pedido…</Text><Action label="Cancelar" onPress={onCancel} secondary /></View>;
  if (phase.kind === 'waiting') {
    return (
      <View style={[styles.codeBox, { borderColor: theme.accent }]}>
        <View accessible accessibilityLiveRegion="polite" accessibilityLabel={`Código ${phase.code.split('').join(' ')}. Aprove em ${phase.server}.`}>
          <Text style={{ color: theme.muted, fontWeight: '700', textAlign: 'center' }}>Confira e aprove em {phase.server}</Text>
          <Text adjustsFontSizeToFit numberOfLines={1} style={[styles.code, { color: theme.ink, textAlign: 'center' }]}>{formatCode(phase.code)}</Text>
        </View>
        <Action label="Cancelar" onPress={onCancel} secondary />
      </View>
    );
  }
  return <Text accessibilityLiveRegion="polite" style={{ color: phase.kind === 'done' ? theme.online : theme.danger, fontWeight: '700' }}>{phase.message}</Text>;
}

/** Configuração manual: URL, porta, token/chave ou usuário e senha, fingerprint e diagnóstico de rota. */
function Advanced({ disabled }: { disabled: boolean }) {
  const theme = usePalette();
  const library = useLibrary();
  const [target, setTarget] = useState<'vitrola' | 'server'>('vitrola');
  const [url, setUrl] = useState('');
  const [port, setPort] = useState('');
  const [token, setToken] = useState('');
  const [user, setUser] = useState('');
  const [password, setPassword] = useState('');
  const [fp, setFp] = useState('');
  const [meshHost, setMeshHost] = useState(library.meshHost ?? '');
  const [saving, setSaving] = useState<'connection' | 'host' | null>(null);
  const [connectionMessage, setConnectionMessage] = useState<{ text: string; error?: boolean } | null>(null);
  const [hostMessage, setHostMessage] = useState<{ text: string; error?: boolean } | null>(null);
  let route: RouteClassification | null = null;
  let routeError: string | null = null;
  try { if (url.trim()) route = describeManualUrl(url, port); } catch (e) { routeError = e instanceof Error ? e.message : 'URL inválida'; }

  async function save() {
    if (disabled || saving) return;
    setConnectionMessage(null);
    if (!route) { setConnectionMessage({ text: routeError ?? 'Informe a URL HTTPS.', error: true }); return; }
    if (route.requiresFingerprint && !(PINNING_AVAILABLE && normalizeFingerprint(fp))) {
      setConnectionMessage({ text: 'Esta rota local exige pinagem de certificado. Para conectar neste aparelho, use o endereço da malha (Tailscale ou Headscale) ou um domínio com HTTPS válido.', error: true });
      return;
    }
    if (target === 'vitrola' && !token.trim() && (!user.trim() || !password)) {
      setConnectionMessage({ text: 'Informe a chave de API ou o usuário e a senha do Vitrola.', error: true });
      return;
    }
    if (target === 'server' && !/^[a-f0-9]{64}$/i.test(token.trim())) {
      setConnectionMessage({ text: 'O token do aparelho precisa ter 64 caracteres hexadecimais.', error: true });
      return;
    }
    Keyboard.dismiss();
    setSaving('connection');
    try {
      if (target === 'vitrola') {
        let auth: SubsonicAuth;
        if (token.trim()) auth = { kind: 'apiKey', apiKey: token.trim() };
        else {
          const salt = Array.from(await getRandomBytesAsync(8), b => b.toString(16).padStart(2, '0')).join('');
          auth = { kind: 'token', username: user.trim(), token: await digestStringAsync(CryptoDigestAlgorithm.MD5, password + salt), salt };
        }
        const baseUrl = normalizeBaseUrl(route.url + new URL(/^https?:/i.test(url) ? url : `https://${url}`).pathname);
        await createSubsonicClient({ baseUrl, auth }).ping();
        await library.saveVitrola({ name: route.hostname, baseUrl, auth, pairedAt: Date.now() });
        setPassword('');
      } else {
        await createAcervoClient({ baseUrl: route.url, token: token.trim() }).packs();
        await library.saveServer({ name: route.hostname, baseUrl: route.url, token: token.trim(), fp: normalizeFingerprint(fp) ?? undefined, pairedAt: Date.now() });
      }
      setToken('');
      setConnectionMessage({ text: 'Conexão verificada e salva.' });
    } catch (e) {
      setConnectionMessage({ text: e instanceof Error ? e.message : 'Não foi possível conectar.', error: true });
    } finally {
      setSaving(null);
    }
  }

  async function saveHost() {
    if (disabled || saving) return;
    setHostMessage(null);
    setSaving('host');
    Keyboard.dismiss();
    try {
      const value = meshHost.trim();
      const host = value ? describeManualUrl(value) : null;
      if (host?.requiresFingerprint) {
        setHostMessage({ text: 'Use o nome HTTPS da malha para descobrir servidores.', error: true });
        return;
      }
      await library.saveMeshHost(host?.url ?? null);
      setMeshHost(host?.url ?? '');
      setHostMessage({ text: host ? 'Host salvo para descoberta.' : 'Host removido da descoberta.' });
    } catch {
      setHostMessage({ text: 'Confira o endereço do host e tente salvar novamente.', error: true });
    } finally {
      setSaving(null);
    }
  }

  const inactive = disabled || saving !== null;
  const field = (value: string, set: (v: string) => void, label: string, extra: object = {}) => (
    <TextInput value={value} onChangeText={set} placeholder={label} placeholderTextColor={theme.muted} accessibilityLabel={label} autoCapitalize="none" autoCorrect={false}
      editable={!inactive} style={[styles.input, { color: theme.ink, borderColor: theme.border, backgroundColor: theme.elevated }]} {...extra} />
  );

  return (
    <Panel>
      <View style={styles.segment}>
        {(['vitrola', 'server'] as const).map(id => (
          <Pressable key={id} accessibilityRole="tab" accessibilityState={{ selected: target === id, disabled: inactive }} disabled={inactive}
            onPress={() => {
              if (id === target) return;
              setTarget(id);
              setToken('');
              setPassword('');
              setConnectionMessage(null);
            }}
            style={[styles.segmentItem, { backgroundColor: target === id ? theme.accent : theme.elevated }]}>
            <Text style={{ color: target === id ? theme.accentInk : theme.ink, fontWeight: '800' }}>{id === 'vitrola' ? 'Vitrola' : SERVER_NAME}</Text>
          </Pressable>
        ))}
      </View>
      {field(url, setUrl, target === 'vitrola' ? 'URL HTTPS do Vitrola/Navidrome' : `URL HTTPS do ${SERVER_NAME}`, { keyboardType: 'url' })}
      {field(port, setPort, 'Porta (opcional)', { keyboardType: 'number-pad' })}
      {field(token, setToken, target === 'vitrola' ? 'Chave de API (opcional)' : 'Token do aparelho (64 hex)', { secureTextEntry: true })}
      {target === 'vitrola' && !token.trim() ? (
        <>
          {field(user, setUser, 'Usuário')}
          {field(password, setPassword, 'Senha', { secureTextEntry: true })}
        </>
      ) : null}
      {field(fp, setFp, 'Fingerprint TLS SHA-256 (só rede local)')}
      {route ? (
        <View style={[styles.diag, { borderColor: theme.border }]} accessible accessibilityLabel={`Diagnóstico: ${route.kind}, ${POLICY_TEXT[route.policy]}`}>
          <Text style={{ color: theme.ink, fontWeight: '700' }}>Rota: {route.kind} · prioridade {route.priority}</Text>
          <Text style={{ color: theme.muted, fontSize: 12 }}>{POLICY_TEXT[route.policy]}</Text>
        </View>
      ) : routeError ? <Text style={{ color: theme.danger }}>{routeError}</Text> : null}
      <Action label={saving === 'connection' ? 'Verificando conexão…' : 'Salvar conexão manual'} onPress={() => void save()} disabled={inactive} />
      {connectionMessage ? <Text accessibilityLiveRegion="polite" style={{ color: connectionMessage.error ? theme.danger : theme.online }}>{connectionMessage.text}</Text> : null}
      <View style={[styles.sep, { backgroundColor: theme.border }]} />
      <Text style={{ color: theme.ink, fontWeight: '700' }}>Host da malha para descoberta</Text>
      <Text style={{ color: theme.muted, fontSize: 12 }}>Ex.: https://homelab.seu-sufixo-magicdns (Tailscale ou Headscale). Usado só para procurar servidores.</Text>
      {field(meshHost, setMeshHost, 'https://host.da.malha', { keyboardType: 'url' })}
      <Action label={saving === 'host' ? 'Salvando host…' : 'Salvar host'} secondary onPress={() => void saveHost()} disabled={inactive} />
      {hostMessage ? <Text accessibilityLiveRegion="polite" style={{ color: hostMessage.error ? theme.danger : theme.online }}>{hostMessage.text}</Text> : null}
    </Panel>
  );
}

/** Online/fora do ar de cada servidor pareado; repete enquanto a tela está aberta. */
function useServerHealth(baseUrl: string | null | undefined, app: 'server' | 'vitrola', active: boolean) {
  const [health, setHealth] = useState<ServerHealth>({ status: 'checking' });
  const [revision, setRevision] = useState(0);
  useEffect(() => {
    if (!baseUrl || !active) return;
    let live = true;
    setHealth(current => (current.status === 'online' ? current : { status: 'checking' }));
    const fetcher = (url: string, init?: { signal?: AbortSignal }) => fetch(url, { signal: init?.signal, redirect: 'error' });
    void checkServerHealth(baseUrl, app, fetcher).then(next => { if (live) setHealth(next); });
    const timer = setTimeout(() => setRevision(v => v + 1), 30_000);
    return () => { live = false; clearTimeout(timer); };
  }, [baseUrl, app, active, revision]);
  return { health, recheck: () => { setHealth({ status: 'checking' }); setRevision(v => v + 1); } };
}

function Connections() {
  const theme = usePalette();
  const library = useLibrary();
  const { route } = useRouter();
  const [error, setError] = useState<string | null>(null);
  const vitrola = useServerHealth(library.vitrola?.baseUrl, 'vitrola', route === 'pairing');
  const server = useServerHealth(library.server?.baseUrl, 'server', route === 'pairing');
  if (library.demo || (!library.vitrola && !library.server)) return null;
  const forget = async (label: string, remove: () => Promise<void>) => {
    const confirmed = await confirmDialog({
      title: `Esquecer ${label}?`, message: 'Para voltar a usar esta biblioteca aqui, pareie o servidor novamente.',
      confirmLabel: 'Esquecer', destructive: true,
    });
    if (!confirmed) return;
    setError(null);
    void remove().catch(() => setError(`Não foi possível esquecer ${label}. Tente novamente.`));
  };
  return (
    <Panel>
      <Text accessibilityRole="header" style={[styles.heading, { color: theme.ink }]}>Pareados neste aparelho</Text>
      {library.vitrola ? (
        <PairedRow title="Vitrola" name={library.vitrola.name} health={vitrola.health} onRecheck={vitrola.recheck}
          onForget={() => void forget('Vitrola', () => library.saveVitrola(null))} />
      ) : null}
      {library.server ? (
        <PairedRow title={SERVER_NAME} name={library.server.name} health={server.health} onRecheck={server.recheck}
          onForget={() => void forget(SERVER_NAME, () => library.saveServer(null))} />
      ) : null}
      <Text style={{ color: theme.muted, fontSize: 12 }}>Esquecer apaga o token só deste aparelho. Para revogar, use a lista de aparelhos no servidor.</Text>
      {error ? <Text accessibilityLiveRegion="polite" style={{ color: theme.danger }}>{error}</Text> : null}
    </Panel>
  );
}

function PairedRow({ title, name, health, onRecheck, onForget }: {
  title: string; name: string; health: ServerHealth; onRecheck: () => void; onForget: () => void;
}) {
  const theme = usePalette();
  const color = health.status === 'online' ? (health.healthy ? theme.online : theme.danger) : health.status === 'offline' ? theme.danger : theme.muted;
  const label = healthLabel(health);
  return (
    <View style={[styles.paired, { borderColor: theme.border }]}>
      <Pressable accessibilityRole="button" accessibilityLabel={`${title}, ${name}. ${label}`} accessibilityHint="Toque para verificar de novo"
        onPress={onRecheck} style={styles.pairedText}>
        <Text style={{ color: theme.ink, fontWeight: '800' }} numberOfLines={1}>{title}</Text>
        <Text style={{ color: theme.muted, fontSize: 12 }} numberOfLines={1}>{name}</Text>
        <View style={styles.status} accessibilityLiveRegion="polite">
          {health.status === 'checking' ? <ActivityIndicator size="small" color={theme.muted} /> : <View style={[styles.statusDot, { backgroundColor: color }]} />}
          <Text style={{ color, fontSize: 12, fontWeight: '700' }}>{label}</Text>
        </View>
      </Pressable>
      <Action label="Esquecer" secondary onPress={onForget} />
    </View>
  );
}

const styles = StyleSheet.create({
  content: { gap: 14, paddingTop: 16, maxWidth: 720, width: '100%', alignSelf: 'center' },
  flex1: { flex: 1 },
  heading: { fontSize: 18, fontWeight: '800' },
  body: { fontSize: 14, lineHeight: 20 },
  input: { minHeight: 46, borderWidth: 1, borderRadius: 12, paddingHorizontal: 12, fontSize: 15 },
  rowBetween: { flexDirection: 'row', alignItems: 'center', gap: 10 },
  discoveryBusy: { flexDirection: 'row', alignItems: 'center', gap: 10 },
  iconHit: { width: 44, height: 44, alignItems: 'center', justifyContent: 'center', marginLeft: 'auto' },
  service: { flexDirection: 'row', gap: 10, alignItems: 'center', borderWidth: StyleSheet.hairlineWidth, borderRadius: 12, padding: 10 },
  advancedToggle: { flexDirection: 'row', alignItems: 'center', gap: 6, minHeight: 44, paddingHorizontal: 4 },
  codeBox: { borderWidth: 2, borderRadius: 16, padding: 14, alignItems: 'center', gap: 8 },
  code: { fontSize: 40, fontWeight: '900', letterSpacing: 4, fontVariant: ['tabular-nums'] },
  segment: { flexDirection: 'row', gap: 6 },
  segmentItem: { flex: 1, minHeight: 44, paddingHorizontal: 8, paddingVertical: 6, borderRadius: 10, alignItems: 'center', justifyContent: 'center' },
  diag: { borderWidth: StyleSheet.hairlineWidth, borderRadius: 10, padding: 10, gap: 2 },
  sep: { height: StyleSheet.hairlineWidth, marginVertical: 4 },
  paired: { flexDirection: 'row', alignItems: 'center', gap: 10, paddingVertical: 6, borderBottomWidth: StyleSheet.hairlineWidth },
  pairedText: { flex: 1, minWidth: 0, minHeight: 44, justifyContent: 'center', gap: 1 },
  status: { flexDirection: 'row', alignItems: 'center', gap: 6, marginTop: 2 },
  statusDot: { width: 8, height: 8, borderRadius: 4 },
});
