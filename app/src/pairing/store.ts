import * as SecureStore from 'expo-secure-store';
import type { SubsonicAuth } from '../library/opensubsonic';

/** Conexão com o Vitrola (OpenSubsonic). O `apiKey` é a chave do APARELHO entregue pelo pareamento. */
export type VitrolaConnection = { name: string; baseUrl: string; auth: SubsonicAuth; pairedAt: number };
/** Conexão com o servidor Sarau (Acervo): token por aparelho do Pairing v2. */
export type SarauServerConnection = { name: string; baseUrl: string; token: string; fp?: string; role?: string; deviceId?: string; pairedAt: number };

const KEYS = { vitrola: 'sarau.connection.vitrola.v1', server: 'sarau.connection.server.v1', meshHost: 'sarau.mesh-host.v1' } as const;
/** Mesmo nível de proteção do Vitrola: Keychain/Keystore, só neste aparelho, desbloqueado. */
const options = { keychainAccessible: SecureStore.WHEN_UNLOCKED_THIS_DEVICE_ONLY };

async function read<T>(key: string): Promise<T | null> {
  try {
    const raw = await SecureStore.getItemAsync(key, options);
    return raw ? (JSON.parse(raw) as T) : null;
  } catch {
    return null;
  }
}

async function write(key: string, value: unknown) {
  if (value === null) await SecureStore.deleteItemAsync(key, options);
  else await SecureStore.setItemAsync(key, JSON.stringify(value), options);
}

export const connectionStore = {
  loadVitrola: () => read<VitrolaConnection>(KEYS.vitrola),
  saveVitrola: (value: VitrolaConnection | null) => write(KEYS.vitrola, value),
  loadServer: () => read<SarauServerConnection>(KEYS.server),
  saveServer: (value: SarauServerConnection | null) => write(KEYS.server, value),
  /** Host da malha informado no Avançado (ex.: https://homelab.<seu-sufixo>), usado só para descoberta. */
  loadMeshHost: () => read<string>(KEYS.meshHost),
  saveMeshHost: (value: string | null) => write(KEYS.meshHost, value),
};
