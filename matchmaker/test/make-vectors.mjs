// Rewrites server/tests/data/join_vectors.json. Only for a deliberate change of
// the format: it cuts off every server and page that still speaks the old one.
import fs from 'node:fs';
import { sodium, joinCode, VECTORS } from './support.mjs';

const from = (first, n) => Uint8Array.from({ length: n }, (_, i) => (first + i) & 255);
const cases = [
  ['XHF4-SD45-45DH', 'offer', 'c2Vzc2lvbi1vbmUtb25l', '{"type":"offer","sdp":"v=0\\r\\n"}'],
  ['XHF4-SD45-45DH', 'answer', 'c2Vzc2lvbi1vbmUtb25l', '{"type":"answer","sdp":"v=0\\r\\n"}'],
  ['0000-0000-0000', 'offer', 'AAAAAAAAAAAAAAAA', ''],
  ['ZZZZ-ZZZZ-ZZZZ', 'answer', '________________', 'Grüße aus Winterberg 🎭'],
].map(([code, kind, session, plain], i) => {
  const secret = joinCode.deriveJoinSecret(sodium, code);
  const nonce = from(i * 40 + 1, 24);
  return { code, room: secret.room, kind, session, plain,
           nonce: Buffer.from(nonce).toString('hex'), box: secret.seal(kind, session, plain, nonce) };
});
const typed = [
  ['XHF4-SD45-45DH', 'XHF4SD4545DH'], [' xhf4 sd45 45dh ', 'XHF4SD4545DH'],
  ['oOiI-lL00-1111', '001111001111'], ['XHF4-SD45-45D', null], ['XHF4-SD45-45DHX', null],
  ['XHF4-SD45-45DU', null], ['XHF4_SD45_45DH', null], ['XHF4-SD45-45Dß', null], ['', null],
].map(([text, code]) => ({ text, code }));
fs.mkdirSync(new URL('.', VECTORS), { recursive: true });
fs.writeFileSync(VECTORS, JSON.stringify({ typed, sealed: cases }, null, 2) + '\n');
