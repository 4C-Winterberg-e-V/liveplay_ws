// The join page over bad networks: packets that arrive late, twice, in another
// order or not at all. Between the browser and the server sits a relay that does
// that to every UDP packet, so DTLS, SCTP and everything above them is the real
// thing. What has to hold on any network:
//
//   • A press either starts the cue once or the page says it came too late.
//     Never twice, and never nothing.
//   • Stop always arrives.
//   • Edits get through, each once, and the page ends up showing what the server has.
//   • After an outage the page finds its way back by itself.
//
// Prints how long a GO takes. usage, with the builds from webrtc-ui-e2e.mjs:
//
//   node server/tests/e2e/webrtc-network-e2e.mjs <liveplay-server> client/.output-remote/public
import { spawn } from 'node:child_process';
import dgram from 'node:dgram';
import fs from 'node:fs';
import http from 'node:http';
import { createRequire } from 'node:module';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = fileURLToPath(new URL('../../..', import.meta.url));
const { chromium } = createRequire(import.meta.url)('playwright');
const [EXE, PAGE] = process.argv.slice(2).map(p => path.resolve(p));
if (!PAGE) { console.error('usage: webrtc-network-e2e.mjs <server> <internet build>'); process.exit(2); }
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'lp-webrtc-net-'));
const sleep = ms => new Promise(r => setTimeout(r, ms));
let failures = 0;
const ok = (name, pass, detail = '') => {
  console.log(`${pass ? 'PASS' : 'FAIL'}  ${name}   ${detail}`);
  if (!pass) ++failures;
};
const freePort = () => new Promise(resolve => {
  const s = net.createServer().listen(0, '127.0.0.1', () => { const { port } = s.address(); s.close(() => resolve(port)); });
});
async function until(what, ms = 10000) {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    try { const v = await what(); if (v) return v; } catch { /* not yet */ }
    await sleep(20);
  }
  return null;
}

// ---- The relay ---------------------------------------------------------------
// One way each: `delay` ± `jitter` ms, `loss` and `twice` as shares of packets.
const NETWORKS = {
  'mobile data': { delay: 50, jitter: 25, loss: 0.02, twice: 0.01 },
  'one bar': { delay: 150, jitter: 100, loss: 0.12, twice: 0.03 },
};
class Relay {
  constructor(quality) { this.q = quality; this.sockets = []; this.down = false; this.packets = 0; }
  later(send) {
    this.packets++;
    if (this.down || Math.random() < this.q.loss) return;
    const once = () => setTimeout(send, Math.max(0, this.q.delay + (Math.random() * 2 - 1) * this.q.jitter));
    once();
    if (Math.random() < this.q.twice) once();
  }
  // Where the browser sends to instead of ip:port.
  async to(ip, port) {
    const front = dgram.createSocket(net.isIPv6(ip) ? 'udp6' : 'udp4');
    this.sockets.push(front);
    const backs = new Map();
    front.on('message', (data, from) => {
      const key = `${from.address}:${from.port}`;
      let back = backs.get(key);
      if (!back) {
        back = dgram.createSocket(net.isIPv6(ip) ? 'udp6' : 'udp4');
        back.on('error', () => {});
        back.on('message', d => this.later(() => { try { front.send(d, from.port, from.address); } catch { /* closed */ } }));
        backs.set(key, back);
        this.sockets.push(back);
      }
      this.later(() => { try { back.send(data, port, ip); } catch { /* closed */ } });
    });
    front.on('error', () => {});
    await new Promise(done => front.bind(0, ip, done));
    return front.address().port;
  }
  close() { for (const s of this.sockets) { try { s.close(); } catch { /* closed */ } } }
}

const children = [];
const start = (cmd, args, options = {}) => {
  const p = spawn(cmd, args, { stdio: ['ignore', 'pipe', 'pipe'], ...options });
  p.log = '';
  p.stdout.on('data', d => { p.log += d; });
  p.stderr.on('data', d => { p.log += d; });
  children.push(p);
  return p;
};
const relays = [];
let browser;
let pageServer;

async function world(name, quality) {
  const where = path.join(dir, name.replace(/\W/g, '-'));
  const [port, mmPort, inspector] = [await freePort(), await freePort(), await freePort()];
  const base = `http://127.0.0.1:${port}`;
  start(process.execPath, [path.join(root, 'matchmaker/node_modules/wrangler/bin/wrangler.js'), 'dev', '--local',
    '--ip', '127.0.0.1', '--port', String(mmPort), '--inspector-port', String(inspector),
    '--persist-to', path.join(where, 'matchmaker')],
  { cwd: path.join(root, 'matchmaker'), detached: process.platform !== 'win32',
    env: { ...process.env, WRANGLER_SEND_METRICS: 'false', CI: '1' } }).group = true;
  const server = start(EXE, ['--port', String(port), '--bind', '127.0.0.1', '--data-dir', path.join(where, 'data'),
    '--matchmaker', `ws://127.0.0.1:${mmPort}`, '--stun', 'none']);
  let token = '';
  const rest = async (p, method = 'GET', body) => {
    const r = await fetch(base + p, { method, body: body && JSON.stringify(body),
      headers: { 'Content-Type': 'application/json', ...(token && { Authorization: `Bearer ${token}` }) } });
    return r.json();
  };
  if (!await until(() => rest('/api/health'))) throw new Error(`the server did not start:\n${server.log.slice(-2000)}`);
  const show = path.join(where, 'show');
  fs.mkdirSync(path.join(show, 'media'), { recursive: true });
  const wav = Buffer.alloc(44 + 48000 * 2 * 60);
  wav.write('RIFF', 0); wav.writeUInt32LE(wav.length - 8, 4); wav.write('WAVEfmt ', 8); wav.writeUInt32LE(16, 16);
  wav.writeUInt16LE(1, 20); wav.writeUInt16LE(1, 22); wav.writeUInt32LE(48000, 24); wav.writeUInt32LE(96000, 28);
  wav.writeUInt16LE(2, 32); wav.writeUInt16LE(16, 34); wav.write('data', 36); wav.writeUInt32LE(wav.length - 44, 40);
  fs.writeFileSync(path.join(show, 'media', 'a.wav'), wav);
  // Cues play over each other: a start carried out twice would show.
  const items = [0, 1, 2].map(i => ({ uuid: `cue-${i}`, index: [i], type: 'audio', displayName: `Cue ${i}`,
    mediaFileName: 'a.wav', mediaPath: 'media/a.wav', color: '', duration: 60, inPoint: 0, outPoint: 60, volume: 1,
    manualStopFade: 0, fadeInDuration: 0, fadeOutDuration: 0, startBehavior: { action: 'nothing' },
    endBehavior: { action: 'nothing' }, duckingBehavior: { mode: 'no-ducking', duckLevel: 1, duckFadeIn: 0, duckFadeOut: 0 },
    events: [], isPlaying: false, currentTime: 0 }));
  fs.writeFileSync(path.join(show, 'show.liveplay'), JSON.stringify({ name: name, version: '2.6.0', folderPath: show,
    items, cartItems: [], cartOnlyItems: [], settings: { autoSave: true } }));
  await rest('/api/project/load', 'POST', { path: path.join(show, 'show.liveplay') });
  await rest('/api/users', 'POST', { name: 'boss', password: 'password1', role: 'admin' });
  token = (await rest('/api/auth/login', 'POST', { name: 'boss', password: 'password1' })).token;
  await until(async () => (await rest('/api/internet', 'PATCH', { enabled: true })).enabled !== undefined);
  const status = await until(async () => { const s = await rest('/api/internet/status'); return s.state === 'ready' && s; }, 30000);
  if (!status) throw new Error('internet access did not get ready');

  // ---- A phone behind the relay
  const context = await browser.newContext({ viewport: { width: 390, height: 844 }, hasTouch: true, isMobile: true, locale: 'en-US' });
  const page = await context.newPage();
  const errors = [];
  page.on('pageerror', e => errors.push(e.message));
  let relay;
  await page.exposeFunction('throughRelay', async (sdp) => {
    // Every connection gets a relay of its own, as another network would.
    relay = new Relay(quality);
    relays.push(relay);
    const lines = [];
    for (const line of sdp.split('\r\n')) {
      const c = /^(a=candidate:\S+ \d+ )(udp)( \d+ )(\S+) (\d+)( typ .*)$/i.exec(line);
      if (c) lines.push(`${c[1]}${c[2]}${c[3]}${c[4]} ${await relay.to(c[4], Number(c[5]))}${c[6]}`);
      else if (!line.startsWith('a=candidate:')) lines.push(line);
    }
    return lines.join('\r\n');
  });
  await page.addInitScript(() => {
    globalThis.links = [];
    const Real = globalThis.RTCPeerConnection;
    globalThis.RTCPeerConnection = class extends Real {
      constructor(...a) { super(...a); globalThis.links.push(this); }
      // The server must not find a way around the relay.
      get localDescription() {
        const d = super.localDescription;
        return d && { type: d.type, sdp: d.sdp.replace(/a=candidate:.*\r\n/g, '') };
      }
      async setRemoteDescription(d) {
        return super.setRemoteDescription({ type: d.type, sdp: await globalThis.throughRelay(d.sdp) });
      }
    };
  });
  const t0 = Date.now();
  await page.goto(`${pageServer.base}/${mmPort}/#${status.code}`);
  await page.fill('.lgn-form input[type=text]', 'boss', { timeout: 40000 });
  await page.fill('.lgn-form input[type=password]', 'password1');
  await page.click('.lgn-form button[type=submit]');
  const row = n => page.locator(`.playlist-item[data-item-uuid=cue-${n}]`);
  ok(`${name}: joins and sees the show`, !!await until(() => row(2).count(), 40000), `${Date.now() - t0} ms from opening the page`);

  // ---- Starting and stopping
  // A new start is a new engine cue: what the log says is what was carried out.
  const plays = () => server.log.split('\n').filter(l => /-> Server .*"type":"(play|play_item|go|trigger)/.test(l)).length;
  const playing = async () => (await rest('/api/cues')).filter(c => c.transport >= 1 && c.transport <= 3).length;
  const took = [];
  let started = 0, late = 0, silent = 0, stuck = 0, twice = 0;
  for (let i = 0; i < 12; ++i) {
    await page.waitForSelector('.conn-pill', { state: 'detached', timeout: 30000 }).catch(() => {});
    const before = plays();
    const t = Date.now();
    await row(1).locator('button[title=Play], button[title=Stop]').first().tap();
    const how = await until(async () => await playing() ? 'started'
      : await page.locator('.peer-notice').count() ? 'late' : null, 12000);
    if (how === 'started') { ++started; took.push(Date.now() - t); } else if (how === 'late') ++late; else ++silent;
    await sleep(300);
    if (plays() - before > 1 || await playing() > 1) ++twice;
    if (how === 'started') await page.locator('.panic-btn').tap();
    else await page.locator('.peer-notice button').tap({ timeout: 1000 }).catch(() => {});
    if (!await until(async () => await playing() === 0, 15000)) ++stuck;
    // Until the page knows, too: its button is Stop as long as it doesn't.
    await until(async () => await row(1).locator('button[title=Play]').count(), 15000);
  }
  took.sort((a, b) => a - b);
  ok(`${name}: every start happens or is reported`, silent === 0, `${started} started, ${late} too late, ${silent} without a word`);
  ok(`${name}: most of them happen`, started >= 9);
  ok(`${name}: none twice`, twice === 0);
  ok(`${name}: every Stop arrives`, stuck === 0);
  console.log(`      a start takes ${took[took.length >> 1]} ms, the slowest ${took.at(-1)} ms`);

  // ---- Edits
  await page.locator('.showmode-toggle').tap();
  await row(2).locator('button[title=Edit]').tap();
  const field = page.locator('.properties-panel input[type=text]').first();
  for (const text of ['One', 'Two', 'Three']) { await field.fill(text); await sleep(150); }
  await field.press('Tab');
  const named = async () => (await rest('/api/project')).items[2].displayName;
  ok(`${name}: the last edit is what stays`, !!await until(async () => await named() === 'Three', 20000));
  await sleep(1500);
  ok(`${name}: and nothing older comes after it`, await named() === 'Three' &&
    await field.inputValue() === 'Three');

  // ---- Out of reach for a while, then another network
  const links = await page.evaluate(() => globalThis.links.length);
  relay.down = true;
  ok(`${name}: an outage is noticed`, !!await until(() => page.locator('.conn-pill, .clm-overlay').count(), 8000));
  await rest('/api/project/items/cue-0', 'PATCH', { displayName: 'Meanwhile' });
  const back = Date.now();
  ok(`${name}: and overcome`, !!await until(async () => !await page.locator('.conn-pill, .clm-overlay').count() &&
    (await row(0).textContent()).includes('Meanwhile'), 30000), `${Date.now() - back} ms`);
  console.log(`      connections: ${links} before the outage, ${await page.evaluate(() => globalThis.links.length)} after`);
  ok(`${name}: no page broke`, errors.length === 0, errors.join('\n'));
}

try {
  const types = { '.html': 'text/html', '.js': 'text/javascript', '.css': 'text/css', '.svg': 'image/svg+xml', '.woff2': 'font/woff2' };
  pageServer = http.createServer((req, res) => {
    // /<matchmaker's port>/…
    const [, mm, rest] = /^\/(\d+)(\/.*)$/.exec(decodeURIComponent(req.url.split('?')[0])) ?? [];
    const file = mm && path.join(PAGE, path.normalize(rest).replace(/\/$/, '/index.html'));
    if (!file || !file.startsWith(PAGE) || !fs.existsSync(file)) { res.statusCode = 404; res.end(); return; }
    res.setHeader('Content-Type', types[path.extname(file)] ?? 'application/octet-stream');
    const data = fs.readFileSync(file);
    res.end(/\.(js|html)$/.test(file) ? data.toString().replaceAll('ws://matchmaker.invalid', `ws://127.0.0.1:${mm}`) : data);
  }).listen(0, '127.0.0.1');
  await new Promise(done => pageServer.once('listening', done));
  pageServer.base = `http://127.0.0.1:${pageServer.address().port}`;
  browser = await chromium.launch();
  await Promise.all(Object.entries(NETWORKS).map(([name, q]) => world(name, q)
    .catch(e => ok(`${name}: came to its end`, false, e.stack))));
} finally {
  await browser?.close().catch(() => {});
  pageServer?.close();
  for (const r of relays) r.close();
  for (const p of children) {
    try { p.group && process.platform !== 'win32' ? process.kill(-p.pid, 'SIGKILL') : p.kill('SIGKILL'); }
    catch { /* gone */ }
  }
  await sleep(300);
  fs.rmSync(dir, { recursive: true, force: true });
}
console.log(failures ? `\n${failures} FAILED` : '\nALL PASSED');
process.exit(failures ? 1 : 0);
