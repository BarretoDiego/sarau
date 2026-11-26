/**
 * Configuração de build. Só variáveis `EXPO_PUBLIC_*` (inlinadas pelo Metro).
 *
 * - `EXPO_PUBLIC_DEMO_MODE=1`: sem servidores, biblioteca e motor de demonstração.
 * - `EXPO_PUBLIC_APP_FLAVOR=personal`: flavor privado; só então `EXPO_PUBLIC_PERSONAL_MESH_HOSTS`
 *   (lista separada por vírgula de URLs HTTPS a sondar na descoberta) é lida.
 *   Nenhum host, tailnet ou token pessoal entra no código-fonte.
 */
const read = (value: string | undefined) => (value ?? '').trim();

export const DEMO_MODE = ['1', 'true', 'yes'].includes(read(process.env.EXPO_PUBLIC_DEMO_MODE).toLowerCase());
export const APP_FLAVOR: 'public' | 'personal' = read(process.env.EXPO_PUBLIC_APP_FLAVOR) === 'personal' ? 'personal' : 'public';

export const PERSONAL_MESH_HOSTS: string[] = APP_FLAVOR === 'personal'
  ? read(process.env.EXPO_PUBLIC_PERSONAL_MESH_HOSTS).split(',').map(entry => entry.trim()).filter(entry => entry.startsWith('https://'))
  : [];

export const APP_SLUG = 'sarau';
export const APP_VERSION = '0.1.0';
