// The join page's HTML (scripts/join-page.mjs) and the small rules around the
// code (utils/overInternet.ts). The page itself, in a browser:
// server/tests/e2e/webrtc-ui-e2e.mjs.
//
// usage:  node client/tests/join-page-tests.mjs      (from the repo root)
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { joinPageHtml } from '../scripts/join-page.mjs';

const settings = 'window.__NUXT__={};window.__NUXT__.config={a:1}';
const html = '<!DOCTYPE html><html><head><link rel="prefetch" as="script" href="./_nuxt/de.js">' +
  '<link rel="modulepreload" href="./_nuxt/a.js"><script type="module" src="./_nuxt/a.js"></script>' +
  '<script id="x" type="application/json">{"title":"LivePlay"}</script></head><body>' +
  `<script>${settings}</script></body></html>`;
const out = joinPageHtml(html, 'wss://m.example/');
const policy = /http-equiv="Content-Security-Policy" content="([^"]*)"/.exec(out)[1];
const rule = name => policy.split('; ').find(r => r.startsWith(`${name} `))?.slice(name.length + 1).split(' ');

assert.ok(out.indexOf('Content-Security-Policy') < out.indexOf('<script'), 'the policy comes before any script');
assert.deepEqual(rule('default-src'), ["'none'"]);
assert.deepEqual(rule('connect-src'), ["'self'", 'wss://m.example']);
assert.deepEqual(rule('script-src'), ["'self'", "'wasm-unsafe-eval'",
  `'sha256-${createHash('sha256').update(settings).digest('base64')}'`], 'exactly the one inline script');
assert.ok(!/'unsafe-inline'/.test(rule('style-src').join()), 'no foreign style sheets');
assert.ok(!out.includes('prefetch') && out.includes('modulepreload'), 'languages load when they are needed');
assert.throws(() => joinPageHtml(html, 'https://m.example'));
assert.throws(() => joinPageHtml('<p>', 'wss://m.example'));

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'join-page-'));
const utils = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'app', 'utils');
for (const name of ['joinCode', 'overInternet'])
  fs.writeFileSync(path.join(tmp, `${name}.mts`),
    fs.readFileSync(path.join(utils, `${name}.ts`), 'utf8').replaceAll("'./joinCode'", "'./joinCode.mts'"));
globalThis.__JOIN_MATCHMAKER__ = 'wss://m.example';
globalThis.__JOIN_STUN__ = 'none';
const kept = new Map();
const moves = [];
globalThis.sessionStorage = { getItem: k => kept.get(k) ?? null, setItem: (k, v) => kept.set(k, v), clear: () => kept.clear() };
globalThis.location = { hash: '', pathname: '/liveplay/remote/', search: '', reload: () => moves.push('reload') };
globalThis.history = { replaceState: (_s, _t, to) => { moves.push(to); location.hash = to.startsWith('#') ? to : ''; } };
globalThis.window = globalThis;
globalThis.top = globalThis.self = globalThis;
const o = await import(pathToFileURL(path.join(tmp, 'overInternet.mts')).href);

assert.equal(o.takeJoinCode(), null, 'nothing yet');
location.hash = '#/settings/about';
assert.equal(o.takeJoinCode(), null, 'a page of the app is not a code');
o.hideJoinCode();
assert.deepEqual(moves, [], 'and stays in the address');
location.hash = '#xhf4-sd45-45dh';
assert.equal(o.takeJoinCode(), 'XHF4SD4545DH');
o.hideJoinCode();
assert.deepEqual(moves.splice(0), ['/liveplay/remote/'], 'the code leaves the address');
assert.equal(o.takeJoinCode(), 'XHF4SD4545DH', 'and is kept for a reload');
kept.set('liveplay.authToken.XHF4SD4545DH', 'lp1.x.y');
o.forgetJoinCode();
assert.equal(kept.size, 0, 'another code: the sign-in is gone too');
assert.deepEqual(moves.splice(0), ['/liveplay/remote/', 'reload']);
o.joinWith('111111111111');
assert.deepEqual(moves.splice(0), ['#111111111111', 'reload']);
assert.equal(o.takeJoinCode(), '111111111111');
assert.equal(o.formatJoinCode('xhf4sd4545dh'), 'XHF4-SD45-45DH');
assert.equal(o.formatJoinCode('half a co'), 'half a co', 'what isn\'t a code stays as typed');
assert.ok(o.sameRelease('2.6.0', '2.6.9') && !o.sameRelease('2.6.0', '2.7.0') && !o.sameRelease('2.6.0', '3.6.0'));

fs.rmSync(tmp, { recursive: true, force: true });
console.log('ALL PASSED');
