// Remote access over the internet as it will really be used: a real browser
// joins with the code, through the real matchmaker running locally, signs in
// and runs a show over WebRTC.
//
// What this pins:
//   • client/app/utils/joinCode.ts and a browser's WebRTC work with the server.
//   • The browser signs in, reads the show, starts and stops a cue.
//   • A signal dropout: GO given during it is not carried out afterwards, Stop
//     is. (The server is frozen for a few seconds; not on Windows.)
//   • A big answer doesn't hold up commands.
//   • Turning internet access off ends the connection at once.
//
// The rules themselves are tests/webrtc_host_test.cpp's, which runs everywhere.
// Starts its own server and matchmaker; nothing leaves this machine. Needs
// `npm ci` in matchmaker/ and Playwright's Chromium.
//
//   node server/tests/e2e/webrtc-e2e.mjs [path-to-liveplay-server]
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import { createRequire, stripTypeScriptTypes } from 'node:module';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const require = createRequire(import.meta.url);
const root = fileURLToPath(new URL('../../..', import.meta.url));
const { chromium } = require('playwright');
const EXE = process.argv[2] || path.join(root, 'server', 'build',
  process.platform === 'win32' ? 'liveplay-server.exe' : 'liveplay-server');
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'lp-webrtc-e2e-'));
const sleep = ms => new Promise(r => setTimeout(r, ms));

let failures = 0;
const ok = (name, pass, detail = '') => {
  console.log(`${pass ? 'PASS' : 'FAIL'}  ${name}   ${detail}`);
  if (!pass) ++failures;
};
const freePort = () => new Promise(resolve => {
  const s = net.createServer().listen(0, '127.0.0.1', () => {
    const { port } = s.address();
    s.close(() => resolve(port));
  });
});
async function until(what, ms = 15000) {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    try { const v = await what(); if (v) return v; } catch { /* not yet */ }
    await sleep(100);
  }
  return null;
}
function writeWav(file, secs) {
  const rate = 48000;
  const data = Buffer.alloc(rate * secs * 4);
  for (let i = 0; i < rate * secs; ++i) {
    const v = Math.round(Math.sin(2 * Math.PI * 440 * i / rate) * 300);   // hardly audible
    data.writeInt16LE(v, i * 4);
    data.writeInt16LE(v, i * 4 + 2);
  }
  const h = Buffer.alloc(44);
  h.write('RIFF', 0); h.writeUInt32LE(36 + data.length, 4); h.write('WAVEfmt ', 8);
  h.writeUInt32LE(16, 16); h.writeUInt16LE(1, 20); h.writeUInt16LE(2, 22);
  h.writeUInt32LE(rate, 24); h.writeUInt32LE(rate * 4, 28); h.writeUInt16LE(4, 32);
  h.writeUInt16LE(16, 34); h.write('data', 36); h.writeUInt32LE(data.length, 40);
  fs.writeFileSync(file, Buffer.concat([h, data]));
}

// ---- In the page -----------------------------------------------------------
// The smallest client that speaks core/peer_protocol.hpp. Sent as source text.
function pageSetup() {
  const enc = new TextEncoder();
  const dec = new TextDecoder();
  const PAYLOAD = 16 * 1024;
  const c = globalThis.lp = { heard: [], meters: 0, closed: false, token: '', next: 1, answers: new Map() };

  const send = (ch, id, text) => {
    const bytes = enc.encode(text);
    let at = 0;
    do {
      const part = bytes.subarray(at, at + PAYLOAD);
      const f = new Uint8Array(5 + part.length);
      f[0] = at + part.length < bytes.length ? 1 : 0;
      new DataView(f.buffer).setUint32(1, id);
      f.set(part, 5);
      ch.send(f);
      at += part.length;
    } while (at < bytes.length);
  };
  const reader = done => {
    const partial = new Map();
    return e => {
      const f = new Uint8Array(e.data);
      const id = new DataView(e.data).getUint32(1);
      const parts = partial.get(id) ?? [];
      parts.push(f.subarray(5));
      if (f[0]) { partial.set(id, parts); return; }
      partial.delete(id);
      const whole = new Uint8Array(parts.reduce((n, p) => n + p.length, 0));
      let at = 0;
      for (const p of parts) { whole.set(p, at); at += p.length; }
      done(id, dec.decode(whole));
    };
  };

  c.now = () => Math.round(c.clock + performance.now() - c.clockAt);
  c.join = async (matchmaker, code) => {
    const secret = globalThis.joinCode.deriveJoinSecret(sodium, code);
    const pc = c.pc = new RTCPeerConnection();
    c.live = pc.createDataChannel('live');
    c.rest = pc.createDataChannel('rest');
    c.lossy = pc.createDataChannel('meters', { ordered: false, maxRetransmits: 0 });
    for (const ch of [c.live, c.rest, c.lossy]) ch.binaryType = 'arraybuffer';
    c.live.onmessage = reader((_, text) => {
      const m = JSON.parse(text);
      if (m.type === 'rtc_clock') { c.clock = m.now; c.clockAt = performance.now(); return; }
      if (m.type === 'rtc_closed') c.closed = performance.now();
      c.heard.push(m);
    });
    c.live.onclose = () => { c.closed ||= performance.now(); };
    c.rest.onmessage = reader((id, text) => {
      const line = text.indexOf('\n');
      c.answers.get(id)?.({ ...JSON.parse(text.slice(0, line)), body: text.slice(line + 1) });
      c.answers.delete(id);
    });
    c.lossy.onmessage = (e) => { ++c.meters; c.lossy.send(new Uint8Array(e.data).slice(0, 5)); };
    const open = Promise.all([c.live, c.rest, c.lossy].map(ch => new Promise(r => { ch.onopen = r; })));
    await pc.setLocalDescription();
    const end = Date.now() + 5000;
    while (pc.iceGatheringState !== 'complete' && Date.now() < end) await new Promise(r => setTimeout(r, 20));

    const ws = new WebSocket(`${matchmaker}/v1/rooms/${secret.room}/guest`);
    const session = sodium.to_base64(sodium.randombytes_buf(16), sodium.base64_variants.URLSAFE_NO_PADDING);
    ws.onopen = () => ws.send(JSON.stringify({ type: 'offer', session,
      box: secret.seal('offer', session, JSON.stringify({ type: 'offer', sdp: pc.localDescription.sdp })) }));
    const sealed = await new Promise((yes, no) => {
      ws.onmessage = e => yes(JSON.parse(e.data).box);
      ws.onclose = e => no(new Error(`matchmaker closed: ${e.code}`));
    });
    await pc.setRemoteDescription(JSON.parse(secret.open('answer', session, sealed)));
    await Promise.race([open, new Promise((_, no) => setTimeout(() => no(new Error('no connection')), 15000))]);
    while (!c.clock) await new Promise(r => setTimeout(r, 20));
  };
  c.call = (method, url, body, at = c.now()) => new Promise(resolve => {
    const id = c.next++;
    c.answers.set(id, resolve);
    // The method first: that is how the server tells reads apart.
    send(c.rest, id, `${JSON.stringify({ method, url, token: c.token, at })}\n${body ? JSON.stringify(body) : ''}`);
  });
  c.say = m => send(c.live, c.next++, JSON.stringify({ at: c.now(), ...m }));
  c.ping = async () => {
    const seen = c.heard.length;
    const t = performance.now();
    c.say({ type: 'ping' });
    while (!c.heard.slice(seen).some(m => m.type === 'pong')) await new Promise(r => setTimeout(r, 2));
    return performance.now() - t;
  };
}

// ---- The run ---------------------------------------------------------------
const children = [];
const start = (cmd, args, options = {}) => {
  const p = spawn(cmd, args, { stdio: ['ignore', 'pipe', 'pipe'], ...options });
  p.log = '';
  p.stdout.on('data', d => { p.log += d; });
  p.stderr.on('data', d => { p.log += d; });
  children.push(p);
  return p;
};
let browser;
let page_server;

async function main() {
  const [port, mmPort, inspector] = [await freePort(), await freePort(), await freePort()];
  const base = `http://127.0.0.1:${port}`;
  const matchmaker = `ws://127.0.0.1:${mmPort}`;
  start(process.execPath, [path.join(root, 'matchmaker/node_modules/wrangler/bin/wrangler.js'), 'dev', '--local',
    '--ip', '127.0.0.1', '--port', String(mmPort), '--inspector-port', String(inspector),
    '--persist-to', path.join(dir, 'matchmaker')],
  { cwd: path.join(root, 'matchmaker'), detached: process.platform !== 'win32',
    env: { ...process.env, WRANGLER_SEND_METRICS: 'false', CI: '1' } }).group = true;
  const server = start(EXE, ['--port', String(port), '--bind', '127.0.0.1', '--data-dir', path.join(dir, 'data'),
    '--matchmaker', matchmaker, '--stun', 'none']);

  let token = '';
  const rest = async (p, method = 'GET', body) => {
    const r = await fetch(base + p, { method, body: body && JSON.stringify(body),
      headers: { 'Content-Type': 'application/json', ...(token && { Authorization: `Bearer ${token}` }) } });
    return { status: r.status, body: await r.json().catch(() => null) };
  };
  if (!await until(async () => (await rest('/api/health')).status === 200))
    throw new Error(`the server did not start:\n${server.log.slice(-2000)}`);

  // A show with one cue, and enough notes to make it a big answer (about 5 MB).
  const wav = path.join(dir, 'tone.wav');
  writeWav(wav, 60);
  const items = [{ uuid: 'cue-1', type: 'audio', displayName: 'Tone', mediaServerPath: wav,
                   manualStopFade: 0, fadeOutDuration: 0, endBehavior: { action: 'nothing' } }];
  let r = await rest('/api/project/document', 'PUT', { name: 'WebRTC', items, cartItems: [],
    notes: 'x'.repeat(5_000_000) });
  ok('the show is loaded', r.status === 200, JSON.stringify(r.body)?.slice(0, 200));
  r = await rest('/api/users', 'POST', { name: 'boss', password: 'password1', role: 'admin' });
  token = (await rest('/api/auth/login', 'POST', { name: 'boss', password: 'password1' })).body?.token ?? '';
  ok('there is an account', !!token, JSON.stringify(r.body));
  r = await rest('/api/internet', 'PATCH', { enabled: true });
  ok('internet access is on', r.status === 200, JSON.stringify(r.body));
  const status = await until(async () => {
    const s = (await rest('/api/internet/status')).body;
    return s.state === 'ready' && s;
  }, 30000);
  ok('the server is at the matchmaker', !!status);
  if (!status) return;

  page_server = http.createServer((_, res) => {
    res.setHeader('Content-Type', 'text/html');
    res.end('<!doctype html><title>join</title>');
  }).listen(0, '127.0.0.1');
  await new Promise(done => page_server.once('listening', done));
  browser = await chromium.launch();
  const page = await browser.newPage();
  page.on('pageerror', e => console.log('page error:', e.message));
  await page.goto(`http://127.0.0.1:${page_server.address().port}/`);
  const sodiumDir = path.join(root, 'matchmaker/node_modules');
  await page.addScriptTag({ path: path.join(sodiumDir, 'libsodium-sumo/dist/modules-sumo/libsodium-sumo.js') });
  await page.addScriptTag({ path: path.join(sodiumDir, 'libsodium-wrappers-sumo/dist/modules-sumo/libsodium-wrappers.js') });
  const joinCode = stripTypeScriptTypes(fs.readFileSync(path.join(root, 'client/app/utils/joinCode.ts'), 'utf8'));
  await page.addScriptTag({ type: 'module', content: `${joinCode}
    globalThis.joinCode = { deriveJoinSecret };` });
  await page.evaluate(() => sodium.ready.then(() => { globalThis.sodium = sodium; }));
  await page.evaluate(pageSetup);

  await page.evaluate(([m, code]) => lp.join(m, code), [matchmaker, status.code.toLowerCase()]);
  ok('the browser is connected', true);
  const call = (method, url, body, at) => page.evaluate(a => lp.call(...a), [method, url, body, at]);
  ok('no show without signing in', (await call('GET', '/api/project')).status === 401);
  r = await call('POST', '/api/auth/login', { name: 'boss', password: 'password1' });
  await page.evaluate(t => { lp.token = t; lp.say({ type: 'rtc_open', token: t }); }, JSON.parse(r.body).token);
  ok('signs in and goes live', !!await until(() => page.evaluate(() => lp.heard.some(m => m.type === 'rtc_opened'))));
  r = await call('GET', '/api/project');
  ok('reads the whole show', r.status === 200 && JSON.parse(r.body).items?.[0]?.uuid === 'cue-1',
    `${(r.body.length / 1e6).toFixed(1)} MB`);

  const playing = async () => {
    const cues = (await rest('/api/cues')).body;
    return cues.some(c => c.transport >= 1 && c.transport <= 3);   // Playing, FadingIn, FadingOut
  };
  ok('nothing plays', !await playing(), JSON.stringify((await rest('/api/cues')).body).slice(0, 300));
  r = await call('POST', '/api/project/items/cue-1/play');
  ok('starts the cue', r.status === 200 && !!await until(playing, 3000), r.body);
  ok('hears about it', !!await until(() => page.evaluate(() =>
    lp.heard.some(m => JSON.stringify(m).includes('cue_state')))));
  await page.evaluate(() => lp.say({ type: 'stop', item_uuid: 'cue-1' }));
  ok('stops it on the live channel', !!await until(async () => !await playing(), 3000));

  const quiet = await page.evaluate(async () => {
    const t = [];
    for (let i = 0; i < 20; ++i) t.push(await lp.ping());
    return t.sort((a, b) => a - b);
  });
  const busy = await page.evaluate(async () => {
    let loading = true;
    const big = Promise.all([1, 2, 3, 4].map(() => lp.call('GET', '/api/project'))).then(() => { loading = false; });
    const t = [];
    while (loading) t.push(await lp.ping());
    await big;
    return t.sort((a, b) => a - b);
  });
  const mid = t => t[Math.floor(t.length / 2)]?.toFixed(0);
  ok('a big answer doesn\'t hold up commands', busy.length > 0 && busy.at(-1) < 500,
    `round trip ${mid(quiet)} ms, during 20 MB ${mid(busy)} ms, at most ${busy.at(-1)?.toFixed(0)} ms (${busy.length})`);
  ok('levels arrive', await page.evaluate(() => lp.meters) > 5);

  if (process.platform !== 'win32') {
    // As after a dropout: both commands arrive seconds after they were given.
    r = await call('POST', '/api/project/items/cue-1/play');
    ok('plays again', !!await until(playing, 3000));
    server.kill('SIGSTOP');
    await sleep(500);
    const late = page.evaluate(() => Promise.all([
      lp.call('POST', '/api/project/items/cue-1/stop'),
      lp.call('POST', '/api/project/items/cue-1/play'),
    ]));
    await sleep(3500);
    server.kill('SIGCONT');
    const [stop, play] = await late;
    ok('after a dropout Stop is carried out', stop.status === 200, String(stop.status));
    ok('and GO is not', play.status === 408 && !await playing(), String(play.status));
    r = await until(async () => {
      const a = await call('POST', '/api/project/items/cue-1/play');
      return a.status === 200 && a;
    }, 5000);
    ok('a new GO works again', !!r);
    await call('POST', '/api/transport/stop_all');
  }

  const t0 = Date.now();
  r = await rest('/api/internet', 'PATCH', { enabled: false });
  const gone = await until(() => page.evaluate(() => lp.closed), 5000);
  ok('turning it off ends the connection at once', r.status === 200 && !!gone && Date.now() - t0 < 2000,
    `${Date.now() - t0} ms`);
}

try {
  await main();
} catch (e) {
  ok('the run came to its end', false, e.stack);
} finally {
  await browser?.close().catch(() => {});
  page_server?.close();
  for (const p of children) {
    try { p.group && process.platform !== 'win32' ? process.kill(-p.pid, 'SIGKILL') : p.kill('SIGKILL'); }
    catch { /* gone */ }
  }
  await sleep(300);
  fs.rmSync(dir, { recursive: true, force: true });
}
console.log(failures ? `\n${failures} FAILED` : '\nALL PASSED');
process.exit(failures ? 1 : 0);
