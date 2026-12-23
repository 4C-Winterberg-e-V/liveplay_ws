// The browser's half of the join code against the vectors the server is held to.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { test } from 'node:test';
import { sodium, joinCode, VECTORS } from './support.mjs';

const { typed, sealed } = JSON.parse(fs.readFileSync(VECTORS));
const { deriveJoinSecret, normalizeJoinCode } = joinCode;

test('reads what people type', () => {
  for (const { text, code } of typed) assert.equal(normalizeJoinCode(text), code, text);
});

test('gives the same rooms and messages as the server', () => {
  for (const v of sealed) {
    const s = deriveJoinSecret(sodium, v.code);
    assert.equal(s.room, v.room);
    assert.equal(s.seal(v.kind, v.session, v.plain, Buffer.from(v.nonce, 'hex')), v.box);
    assert.equal(s.open(v.kind, v.session, v.box), v.plain);
  }
});

test('refuses whatever is not exactly the message', () => {
  const [v] = sealed;
  const s = deriveJoinSecret(sodium, v.code);
  const box = s.seal('offer', v.session, 'hello');
  assert.equal(s.open('offer', v.session, box), 'hello');
  assert.notEqual(s.seal('offer', v.session, 'hello'), box, 'a new nonce every time');
  const raw = Buffer.from(box, 'base64url');
  for (let i = 0; i < raw.length; ++i) {
    const bad = Buffer.from(raw);
    bad[i] ^= 1;
    assert.equal(s.open('offer', v.session, bad.toString('base64url')), null, `byte ${i}`);
  }
  assert.equal(s.open('answer', v.session, box), null, 'as an answer');
  assert.equal(s.open('offer', 'another-attempt-0', box), null, 'in another attempt');
  assert.equal(deriveJoinSecret(sodium, '0000-0000-0001').open('offer', v.session, box), null, 'with another code');
  for (const junk of ['', 'AAAA', box.slice(0, -4), '!!!', box + '=='])
    assert.equal(s.open('offer', v.session, junk), null, junk);
  assert.equal(deriveJoinSecret(sodium, 'nonsense'), null);
});
