// The phone interface over both ways to a server: the show's own network (HTTP
// and a WebSocket) and the internet (WebRTC, through the real matchmaker running
// locally). The same steps run on both, and have to come out the same.
//
// What this pins besides:
//   • What the internet page asks for by itself is all allowed.
//   • An edit is saved into the show's file, without the page naming that file.
//   • A connection that dies is replaced, and what changed meanwhile shows up.
//   • A GO that arrives too late isn't carried out, and the page says so.
//   • The join page: the code typed in, messages for what goes wrong, nothing
//     loaded from the show computer, its Content Security Policy, no frames.
//   • The settings on the show computer: switch, code, QR code, devices, new code.
//
// The connection itself is webrtc-e2e.mjs's and webrtc_host_test.cpp's. Starts
// its own server and matchmaker; nothing leaves this machine. Needs `npm ci` in
// matchmaker/, Playwright's Chromium and the interface built twice (client/):
//
//   npm run build            into .output/public
//   LIVEPLAY_JOIN_MATCHMAKER=ws://matchmaker.invalid LIVEPLAY_JOIN_STUN=none \
//     npm run build:remote   into .output-remote/public
//   node server/tests/e2e/webrtc-ui-e2e.mjs <liveplay-server> client/.output/public \
//     client/.output-remote/public [folder for screenshots]
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import { createRequire } from 'node:module';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const require = createRequire(import.meta.url);
const root = fileURLToPath(new URL('../../..', import.meta.url));
const { chromium } = require('playwright');
const [EXE, LAN_UI, JOIN_UI, SHOTS] = process.argv.slice(2).map(p => path.resolve(p));
if (!JOIN_UI) { console.error('usage: webrtc-ui-e2e.mjs <server> <build> <internet build> [screenshots]'); process.exit(2); }
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'lp-webrtc-ui-'));
const VERSION = JSON.parse(fs.readFileSync(path.join(root, 'client/package.json'), 'utf8')).version;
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
async function until(what, ms = 10000) {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    try { const v = await what(); if (v) return v; } catch { /* not yet */ }
    await sleep(50);
  }
  return null;
}
function writeWav(file, secs, hz) {
  const rate = 48000;
  const data = Buffer.alloc(rate * secs * 4);
  for (let i = 0; i < rate * secs; ++i) {
    const v = Math.round(Math.sin(2 * Math.PI * hz * i / rate) * 300 * (1 + Math.sin(i / rate)));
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

const children = [];
const start = (cmd, args, options = {}) => {
  const p = spawn(cmd, args, { stdio: ['ignore', 'pipe', 'pipe'], ...options });
  p.log = '';
  p.stdout.on('data', d => { p.log += d; });
  p.stderr.on('data', d => { p.log += d; });
  children.push(p);
  return p;
};
const shot = (page, name) => SHOTS && page.screenshot({ path: path.join(SHOTS, `${name}.png`) });
let browser;
let pageServer;

const PHONE = { viewport: { width: 390, height: 844 }, hasTouch: true, isMobile: true, deviceScaleFactor: 2, locale: 'en-US' };

async function main() {
  const [port, mmPort, inspector] = [await freePort(), await freePort(), await freePort()];
  const base = `http://127.0.0.1:${port}`;
  const matchmaker = `ws://127.0.0.1:${mmPort}`;

  // The internet build, as a page of its own. It was built for a matchmaker
  // that doesn't exist; this one's address is filled in on the way out.
  const types = { '.html': 'text/html', '.js': 'text/javascript', '.css': 'text/css', '.svg': 'image/svg+xml',
    '.woff2': 'font/woff2', '.png': 'image/png', '.json': 'application/json' };
  pageServer = http.createServer((req, res) => {
    const url = decodeURIComponent(req.url.split('?')[0]);
    if (url === '/frame') { res.setHeader('Content-Type', 'text/html'); res.end('<iframe src="/liveplay/remote/" width=380 height=500>'); return; }
    // Where it is going to be, and the same page from an older release.
    const [, at, rest] = /^\/liveplay\/(remote|old)(\/.*)$/.exec(url) ?? [];
    if (!at) { res.statusCode = 404; res.end(); return; }
    const file = path.join(JOIN_UI, path.normalize(rest).replace(/\/$/, '/index.html'));
    if (!file.startsWith(JOIN_UI) || !fs.existsSync(file)) { res.statusCode = 404; res.end(); return; }
    res.setHeader('Content-Type', types[path.extname(file)] ?? 'application/octet-stream');
    const data = fs.readFileSync(file);
    if (!/\.(js|html)$/.test(file)) { res.end(data); return; }
    const text = data.toString().replaceAll('ws://matchmaker.invalid', matchmaker);
    res.end(at === 'old' && file.endsWith('.js') ? text.replaceAll(VERSION, '1.9.0') : text);
  }).listen(0, '127.0.0.1');
  await new Promise(done => pageServer.once('listening', done));
  const joinPage = `http://127.0.0.1:${pageServer.address().port}/liveplay/remote/`;

  start(process.execPath, [path.join(root, 'matchmaker/node_modules/wrangler/bin/wrangler.js'), 'dev', '--local',
    '--ip', '127.0.0.1', '--port', String(mmPort), '--inspector-port', String(inspector),
    '--persist-to', path.join(dir, 'matchmaker')],
  { cwd: path.join(root, 'matchmaker'), detached: process.platform !== 'win32',
    env: { ...process.env, WRANGLER_SEND_METRICS: 'false', CI: '1' } }).group = true;
  const server = start(EXE, ['--port', String(port), '--bind', '127.0.0.1', '--data-dir', path.join(dir, 'data'),
    '--web-root', LAN_UI, '--matchmaker', matchmaker, '--stun', 'none', '--join-page', joinPage]);

  let token = '';
  const rest = async (p, method = 'GET', body) => {
    const r = await fetch(base + p, { method, body: body && JSON.stringify(body),
      headers: { 'Content-Type': 'application/json', ...(token && { Authorization: `Bearer ${token}` }) } });
    return { status: r.status, body: await r.json().catch(() => null) };
  };
  if (!await until(async () => (await rest('/api/health')).status === 200))
    throw new Error(`the server did not start:\n${server.log.slice(-2000)}`);

  // ---- A show on disk -------------------------------------------------------
  const show = path.join(dir, 'show');
  fs.mkdirSync(path.join(show, 'media'), { recursive: true });
  const names = ['Walk-in music', 'Opening', 'Thunder', 'Applause'];
  const items = names.map((displayName, i) => {
    writeWav(path.join(show, 'media', `${i}.wav`), 60, 220 * (i + 1));
    return { uuid: `cue-${i + 1}`, index: [i], type: 'audio', displayName, mediaFileName: `${i}.wav`,
      mediaPath: `media/${i}.wav`, color: '', duration: 60, inPoint: 0, outPoint: 60, volume: 1,
      manualStopFade: 0, fadeInDuration: 0, fadeOutDuration: 0, startBehavior: { action: 'nothing' },
      endBehavior: { action: 'nothing' }, duckingBehavior: { mode: 'stop-all', duckLevel: 0.2, duckFadeIn: 0.5, duckFadeOut: 1 },
      events: [], isPlaying: false, currentTime: 0 };
  });
  const file = path.join(show, 'show.liveplay');
  fs.writeFileSync(file, JSON.stringify({ name: 'Summer Play', version: '2.6.0', folderPath: show, items,
    cartItems: [{ slot: 0, itemUuid: 'cue-3', index: [2] }], cartOnlyItems: [], settings: { autoSave: true } }));
  let r = await rest('/api/project/load', 'POST', { path: file });
  ok('the show is open', r.status === 200, r.status === 200 ? '' : JSON.stringify(r.body));
  await rest('/api/users', 'POST', { name: 'boss', password: 'password1', role: 'admin' });
  token = (await rest('/api/auth/login', 'POST', { name: 'boss', password: 'password1' })).body?.token ?? '';
  await rest('/api/remote', 'PATCH', { enabled: true });

  browser = await chromium.launch();
  const errors = [];
  const violations = [];
  const open = async (url, options = PHONE) => {
    const context = await browser.newContext(options);
    const page = await context.newPage();
    page.on('pageerror', e => errors.push(e.message));
    page.on('console', (m) => { if (/Content.Security.Policy/i.test(m.text())) violations.push(m.text()); });
    page.asked = new Set();
    page.on('request', r => page.asked.add(new URL(r.url()).origin));
    page.on('websocket', w => page.asked.add(new URL(w.url()).origin));
    await page.addInitScript(() => {
      globalThis.links = [];
      const Real = globalThis.RTCPeerConnection;
      globalThis.RTCPeerConnection = class extends Real { constructor(...a) { super(...a); globalThis.links.push(this); } };
    });
    await page.goto(url);
    return page;
  };
  const signIn = async (page) => {
    await page.locator('.lgn-form').waitFor({ timeout: 15000 }).catch(async (e) => { await shot(page, 'no-login'); throw e; });
    await page.fill('.lgn-form input[type=text]', 'boss');
    await page.fill('.lgn-form input[type=password]', 'password1');
    await page.click('.lgn-form button[type=submit]');
  };

  // ---- The settings on the show computer ------------------------------------
  const desk = await open(`${base}/#/settings/remote`,
    { viewport: { width: 1280, height: 1000 }, deviceScaleFactor: 2, locale: 'en-US' });
  await signIn(desk);
  const box = desk.locator('.internet-access input[type=checkbox]');
  ok('settings: the switch is there, and off', !!await until(async () => await box.count() && !await box.isChecked()));
  await box.click();
  ok('settings: turned on, the server is ready',
    !!await desk.locator('.internet-state--ready').waitFor({ timeout: 30000 }).then(() => true, () => false));
  const code = (await desk.locator('.internet-code').textContent()).trim();
  ok('settings: the code and the QR code', /^\w{4}-\w{4}-\w{4}$/.test(code) && await desk.locator('.internet-qr svg').count() === 1);

  const playing = async () => (await rest('/api/cues')).body.filter(c => c.transport >= 1 && c.transport <= 3).length;
  const saved = () => JSON.parse(fs.readFileSync(file, 'utf8')).items;

  // ---- The same on both ways ------------------------------------------------
  const row = (page, n) => page.locator(`.playlist-item[data-item-uuid=cue-${n}]`);
  const press = (page, n) => row(page, n).locator('button[title=Play], button[title=Stop]').first().tap();
  const drawn = (page, n) => row(page, n).locator('canvas').evaluate((c) => {
    const px = c.getContext('2d').getImageData(0, 0, c.width, c.height).data;
    return px.some(v => v);
  });
  const run = async (how, url) => {
    const page = await open(url);
    await signIn(page);
    ok(`${how}: signs in and sees the show`, !!await until(async () => await page.locator('.playlist-item').count() === 4, 20000));
    ok(`${how}: with the waveforms`, !!await until(() => drawn(page, 3)));
    await press(page, 2);
    ok(`${how}: starts a cue`, !!await until(async () => await playing() === 1));
    ok(`${how}: shows it playing`, !!await until(() => row(page, 2).locator('.status-pill.playing').count()));
    ok(`${how}: with levels`, !!await until(() => page.evaluate(() =>
      [...document.querySelectorAll('.output-meters .stereo-meter__fill')].some(e => !/inset\(100% /.test(e.style.clipPath))
      || null), 5000));
    await sleep(400);
    await shot(page, `${how}-playlist`);
    await page.locator('.panic-btn').tap();
    ok(`${how}: stops everything`, !!await until(async () => await playing() === 0));

    await page.locator('.showmode-toggle').tap();
    await row(page, 4).locator('button[title="Edit"]').tap();
    const field = page.locator('.properties-panel input[type=text]').first();
    await field.fill(`Applause ${how}`);
    await field.press('Tab');
    ok(`${how}: an edit is in the show's file`, !!await until(() => saved()[3].displayName === `Applause ${how}`));
    ok(`${how}: and the rest of it as it was`, saved().every((it, i) => it.mediaPath === `media/${i}.wav`));
    await shot(page, `${how}-edit`);
    await page.locator('.properties-panel .close-btn').tap();
    await page.locator('.showmode-toggle').tap();
    await rest('/api/project/items/cue-1', 'PATCH', { displayName: `Doors ${how}` });
    ok(`${how}: hears what others change`, !!await until(async () => (await row(page, 1).textContent()).includes(`Doors ${how}`)));
    return page;
  };
  const lan = await run('network', `${base}/`);
  await lan.context().close();

  // ---- The join page ----------------------------------------------------------
  const join = await open(joinPage);
  const codeField = join.locator('.join input');
  await codeField.waitFor({ timeout: 15000 });
  await shot(join, 'join-code');
  await codeField.fill('XHF4-SD45');
  await join.locator('.join-btn').tap();
  ok('join page: says when it isn\'t a code', !!await until(() => join.locator('.join-error').count()));
  await shot(join, 'join-invalid');
  await codeField.fill('0000 0000 0000');
  await join.locator('.join-btn').tap();
  ok('join page: says when nobody is there', !!await until(() => join.locator('.join-error', { hasText: 'online' }).count(), 15000));
  await shot(join, 'join-offline');
  await join.locator('.join-btn').tap();
  await codeField.waitFor();
  await codeField.fill(code.toLowerCase().replaceAll('-', ''));
  await codeField.press('Enter');
  await join.locator('.lgn-form').waitFor({ timeout: 15000 });
  await shot(join, 'join-login');
  ok('join page: another code from the sign-in', await join.locator('.lgn-btn', { hasText: 'Another' }).count() === 1);
  await signIn(join);
  await row(join, 2).locator('button[title="Set As Next"]').tap({ timeout: 15000 });
  await join.locator('.play-next-btn:not([disabled])').tap({ timeout: 15000 });
  ok('join page: from the code to GO', !!await until(async () => await playing() === 1));
  await join.locator('.panic-btn').tap();
  await until(async () => await playing() === 0);
  const kept = await join.evaluate(() => ({ local: JSON.stringify({ ...localStorage }), token:
    Object.entries({ ...sessionStorage }).find(([k]) => k.startsWith('liveplay.authToken'))?.[1] ?? '' }));
  const until_ = JSON.parse(Buffer.from(kept.token.split('.')[1] ?? 'e30', 'base64url').toString()).x - Date.now() / 1000;
  ok('join page: signed in for this tab, and for hours', until_ > 3600 && until_ < 24 * 3600 && !kept.local.includes('lp1.'));
  ok('join page: loads nothing from the show computer', [...join.asked].every(o => [new URL(joinPage).origin, matchmaker].includes(o)),
    [...join.asked].join(' '));
  ok('join page: its policy is in nobody\'s way', violations.length === 0, violations.join('\n'));
  ok('join page: and stops foreign code', await join.evaluate(async (elsewhere) => {
    const s = document.createElement('script');
    s.textContent = 'globalThis.foreign = true';
    document.head.append(s);
    const sent = await fetch(elsewhere).then(() => true, () => false);
    return !globalThis.foreign && !sent;
  }, `${base}/api/health`));
  violations.length = 0;
  // Another QR code, opened in the same tab.
  await join.evaluate(() => { location.hash = '#1111-1111-1111'; });
  ok('join page: another link in the same tab', !!await until(async () =>
    (await join.locator('.join-status').textContent()).includes('1111-1111-1111'), 15000));
  await join.context().close();
  const framed = await open(joinPage.replace('/liveplay/remote/', '/frame'));
  ok('join page: not in a frame', !!await until(() => framed.frameLocator('iframe').locator('.join a').count(), 15000) &&
    await framed.frameLocator('iframe').locator('input').count() === 0);
  await framed.context().close();
  const old = await open(`${joinPage.replace('remote', 'old')}#${code}`);
  await signIn(old);
  ok('join page: says when the versions differ', !!await until(() =>
    old.locator('.peer-notice', { hasText: '1.9.0' }).count(), 15000));
  await shot(old, 'join-version');
  await old.locator('.peer-notice button').tap();
  await old.reload();
  await old.locator('.playlist-item').first().waitFor({ timeout: 15000 });
  await sleep(300);
  ok('join page: once', await old.locator('.peer-notice').count() === 0);
  await old.context().close();

  const page = await run('internet', `${joinPage}#${code}`);
  ok('internet: the code is gone from the address', !page.url().includes('#'), page.url());

  // ---- Only over the internet -----------------------------------------------
  const refused = () => server.log.split('\n').filter(l => / refused from webrtc:/.test(l));
  ok('nothing was asked for that isn\'t allowed', refused().length === 0, refused().join('\n'));
  await desk.locator('.internet-access h4').evaluate(e => e.scrollIntoView());
  ok('settings: the device is listed', !!await until(() => desk.locator('.internet-devices li', { hasText: 'boss' }).count()));
  await shot(desk, 'settings');

  await page.reload();
  ok('a reload needs neither the code nor signing in', !!await until(async () => await page.locator('.playlist-item').count() === 4, 20000));

  // What isn't allowed, if some way to it is left: it is said, and the page
  // shows again what the server has.
  await page.evaluate(async () => {
    const nuxt = document.querySelector('#__nuxt').__vue_app__.config.globalProperties.$nuxt;
    await nuxt.$liveplay.removeProjectItem('cue-1').catch(() => {});
  });
  ok('a refused change is said', !!await until(() => page.locator('.peer-notice', { hasText: 'own network' }).count()));
  ok('and the show is still whole', !!await until(async () => await page.locator('.playlist-item').count() === 4) &&
    (await rest('/api/project')).body.items.length === 4);
  await page.locator('.peer-notice button').tap();

  // The way there breaks, without a word: what leaving the Wi-Fi looks like.
  let n = await page.evaluate(() => links.length);
  await page.evaluate(() => links.at(-1).close());
  await rest('/api/project/items/cue-1', 'PATCH', { displayName: 'Changed meanwhile' });
  ok('a dead connection is noticed', !!await until(() => page.locator('.conn-pill').count(), 5000));
  await shot(page, 'internet-lost');
  const t0 = Date.now();
  ok('and replaced by a new one', !!await until(async () => !await page.locator('.conn-pill').count(), 5000), `${Date.now() - t0} ms`);
  ok('by exactly one', await page.evaluate(() => links.length) === n + 1);
  ok('with what changed meanwhile', !!await until(async () => (await row(page, 1).textContent()).includes('Changed meanwhile')));
  await press(page, 2);
  ok('and it works', !!await until(async () => await playing() === 1));

  if (process.platform !== 'win32') {
    // The server hears nothing for a few seconds: Stop counts, GO doesn't.
    await sleep(300);
    server.kill('SIGSTOP');
    await sleep(300);
    await page.locator('.panic-btn').tap();
    await press(page, 3);
    await sleep(2600);
    server.kill('SIGCONT');
    ok('after a dropout Stop is carried out and GO is not', !!await until(async () => await playing() === 0));
    ok('and the page says so', !!await until(() => page.locator('.peer-notice').count(), 3000));
    await shot(page, 'internet-late');
    await sleep(500);
    ok('nothing starts afterwards', await playing() === 0);
  }

  // ---- A new code -------------------------------------------------------------
  await desk.locator('.internet-actions button').click();
  await shot(desk, 'settings-replace');
  await desk.locator('.internet-btn--danger').click();
  const other = await until(async () => {
    const c = (await desk.locator('.internet-code').textContent()).trim();
    return c !== code && c;
  });
  ok('settings: a new code', !!other);
  ok('the old one is worth nothing', !!await until(() => page.locator('.clm-error', { hasText: 'has been replaced' }).count(), 15000));
  await shot(page, 'internet-replaced');
  await box.click();
  ok('settings: turned off', !!await until(async () => !await box.isChecked() && !await desk.locator('.internet-code').count()));
  ok('the policy was in nobody\'s way', violations.length === 0, violations.join('\n'));
  ok('no page broke', errors.length === 0, errors.join('\n'));
}

try {
  await main();
} catch (e) {
  ok('the run came to its end', false, e.stack);
} finally {
  await browser?.close().catch(() => {});
  pageServer?.close();
  for (const p of children) {
    try { p.group && process.platform !== 'win32' ? process.kill(-p.pid, 'SIGKILL') : p.kill('SIGKILL'); }
    catch { /* gone */ }
  }
  await sleep(300);
  fs.rmSync(dir, { recursive: true, force: true });
}
console.log(failures ? `\n${failures} FAILED` : '\nALL PASSED');
process.exit(failures ? 1 : 0);
