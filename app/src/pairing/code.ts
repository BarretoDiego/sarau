/**
 * Código de confirmação de 6 dígitos do Pairing v2:
 * `code = uint32_be(HMAC_SHA256(key = hex(secret), msg = utf8(nonce))[0..4]) % 1_000_000`, 6 dígitos.
 * Vetor obrigatório: secret 00112233445566778899aabbccddeeff, nonce 0123456789abcdef → 625877.
 *
 * O SHA-256 é injetado (expo-crypto no app, node:crypto nos testes), e o HMAC é montado aqui —
 * mesma construção que o Vitrola usa em `src/data/pairing.ts`.
 */
export type Sha256 = (data: Uint8Array) => Promise<Uint8Array>;

export async function confirmationCode(secretHex: string, nonce: string, sha256: Sha256): Promise<string> {
  const key = (secretHex.match(/../g) ?? []).map(byte => Number.parseInt(byte, 16));
  if (key.length === 0 || key.length > 64 || key.some(Number.isNaN)) throw new Error('Segredo de pareamento inválido.');
  const message = new TextEncoder().encode(nonce);
  const inner = new Uint8Array(64 + message.length).fill(0x36, 0, 64);
  const outer = new Uint8Array(96).fill(0x5c, 0, 64);
  key.forEach((byte, index) => { inner[index] ^= byte; outer[index] ^= byte; });
  inner.set(message, 64);
  outer.set(await sha256(inner), 64);
  const digest = await sha256(outer);
  const value = new DataView(digest.buffer, digest.byteOffset, digest.byteLength).getUint32(0);
  return String(value % 1_000_000).padStart(6, '0');
}

export const formatCode = (code: string) => (code.length === 6 ? `${code.slice(0, 3)} ${code.slice(3)}` : code);
