// The browser's half of the join code: from "XHF4-SD45-45DH" to the room at
// the matchmaker and the keys that seal the WebRTC setup messages. The server's
// half, with the reasons, is server/include/liveplay/core/join_code.hpp. Both
// are held to server/tests/data/join_vectors.json.
//
// libsodium is passed in (libsodium-wrappers-sumo, after `await ready`): it is
// a large WASM file that only the join page needs.

export interface Sodium {
  crypto_pwhash_ALG_ARGON2ID13: number;
  base64_variants: { URLSAFE_NO_PADDING: number };
  from_string(s: string): Uint8Array;
  to_string(b: Uint8Array): string;
  to_base64(b: Uint8Array, variant: number): string;
  from_base64(s: string, variant: number): Uint8Array;
  randombytes_buf(n: number): Uint8Array;
  crypto_pwhash(len: number, password: Uint8Array, salt: Uint8Array,
                passes: number, memory: number, alg: number): Uint8Array;
  crypto_kdf_derive_from_key(len: number, id: number, context: string, key: Uint8Array): Uint8Array;
  crypto_aead_xchacha20poly1305_ietf_encrypt(m: Uint8Array, ad: Uint8Array, nsec: null,
                                             nonce: Uint8Array, key: Uint8Array): Uint8Array;
  crypto_aead_xchacha20poly1305_ietf_decrypt(nsec: null, c: Uint8Array, ad: Uint8Array,
                                             nonce: Uint8Array, key: Uint8Array): Uint8Array;
}

const ALPHABET = '0123456789ABCDEFGHJKMNPQRSTVWXYZ';
const NONCE_BYTES = 24;
const TAG_BYTES = 16;

// What somebody typed, as the 12 characters it stands for, or null.
export function normalizeJoinCode(typed: string): string | null {
  const code = typed.replace(/[- ]/g, '').replace(/[a-z]/g, c => c.toUpperCase())
    .replace(/[IL]/g, '1').replace(/O/g, '0');
  return code.length === 12 && [...code].every(c => ALPHABET.includes(c)) ? code : null;
}

export type JoinKind = 'offer' | 'answer';

export interface JoinSecret {
  room: string;
  seal(kind: JoinKind, session: string, plain: string, nonce?: Uint8Array): string;
  // Null when it was altered, sealed with another code or meant for another attempt.
  open(kind: JoinKind, session: string, box: string): string | null;
}

// Takes a noticeable moment and 64 MiB, on purpose. Null if it can't be a code.
export function deriveJoinSecret(sodium: Sodium, typed: string): JoinSecret | null {
  const code = normalizeJoinCode(typed);
  if (!code) return null;
  const b64 = sodium.base64_variants.URLSAFE_NO_PADDING;
  const master = sodium.crypto_pwhash(32, sodium.from_string(code),
    sodium.from_string('liveplay-join-v1'), 3, 64 * 1024 * 1024,
    sodium.crypto_pwhash_ALG_ARGON2ID13);
  const derive = (id: number, len: number) =>
    sodium.crypto_kdf_derive_from_key(len, id, 'lpjoinv1', master);
  const room = sodium.to_base64(derive(1, 16), b64);
  const keys = { offer: derive(2, 32), answer: derive(3, 32) };
  master.fill(0);
  const bound = (kind: JoinKind, session: string) =>
    sodium.from_string(`${kind}|${room}|${session}`);

  return {
    room,
    // `nonce` is for the test vectors only: one must never be used twice.
    seal(kind, session, plain, nonce = sodium.randombytes_buf(NONCE_BYTES)) {
      const sealed = sodium.crypto_aead_xchacha20poly1305_ietf_encrypt(
        sodium.from_string(plain), bound(kind, session), null, nonce, keys[kind]);
      const box = new Uint8Array(nonce.length + sealed.length);
      box.set(nonce);
      box.set(sealed, nonce.length);
      return sodium.to_base64(box, b64);
    },
    open(kind, session, box) {
      try {
        const raw = sodium.from_base64(box, b64);
        if (raw.length < NONCE_BYTES + TAG_BYTES) return null;
        return sodium.to_string(sodium.crypto_aead_xchacha20poly1305_ietf_decrypt(
          null, raw.subarray(NONCE_BYTES), bound(kind, session),
          raw.subarray(0, NONCE_BYTES), keys[kind]));
      } catch {
        return null;
      }
    },
  };
}
