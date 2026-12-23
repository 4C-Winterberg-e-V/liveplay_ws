// =====================================================================
// peer-link-tests.mjs  —  the interface's transport over the internet
// ---------------------------------------------------------------------
// usage:  node client/tests/peer-link-tests.mjs         (from the repo root)
//
// app/utils/peerLink.ts against a stand-in for WebRTC, the matchmaker and the
// server. What it pins:
//
//   * requests and the live socket look like fetch() and a WebSocket;
//   * a command says when it was given, not when it could be sent;
//   * a quiet connection is reported and replaced, or kept when it comes back;
//   * after a replacement a Stop is said again and a GO never is;
//   * there are never more requests under way than the server takes.
//
// With the real server, matchmaker and browser: server/tests/e2e/webrtc-ui-e2e.mjs.
// Also: utils/peerItemPatch.ts, what of an edited cue may be sent at all.
// =====================================================================
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'peer-link-'));
async function load(rel) {
  const mts = path.join(tmp, path.basename(rel).replace(/\.ts$/, '.mts'));
  fs.copyFileSync(path.join(here, '..', 'app', rel), mts);
  return import(pathToFileURL(mts).href);
}
const L = await load('utils/peerLink.ts');
const P = await load('utils/peerItemPatch.ts');

let failures = 0, passes = 0;
const check = (ok, msg) => { if (ok) passes++; else { failures++; console.error('FAIL', msg); } };
const eq = (got, want, msg) => check(JSON.stringify(got) === JSON.stringify(want),
  `${msg}: got ${JSON.stringify(got)}, want ${JSON.stringify(want)}`);
const sleep = ms => new Promise(r => setTimeout(r, ms));
async function until(what, ms = 3000) {
  const end = Date.now() + ms;
  while (Date.now() < end) { if (what()) return true; await sleep(5); }
  return false;
}

// ---- Stand-ins --------------------------------------------------------------
const world = { conns: [], closeWith: 0, busy: false, clock: 1_000_000, hold: false };
const serverNow = () => world.clock + performance.now();
class Channel {
  constructor(pc, label) { this.pc = pc; this.label = label; this.reader = L.frameReader((id, t) => pc.heard(label, id, t)); }
  send(f) {
    if (this.pc.dead) return;                        // gone into the void
    this.reader(f.buffer);
  }
}
class FakePc {
  constructor() {
    this.ch = {}; this.iceGatheringState = 'complete'; this.connectionState = 'new';
    this.log = []; this.live = []; this.open = 0; this.most = 0; world.conns.push(this);
  }
  createDataChannel(label) { return (this.ch[label] = new Channel(this, label)); }
  async setLocalDescription() { this.localDescription = { sdp: 'offer' }; }
  async setRemoteDescription() {
    this.connectionState = 'connected';
    this.tick = setInterval(() => this.tell('live', { type: 'rtc_clock', now: serverNow() }), 20);
  }
  tell(label, m, id = 1) {
    if (this.dead || this.closed) return;
    for (const f of L.toFrames(id, typeof m === 'string' ? m : JSON.stringify(m)))
      this.ch[label].onmessage?.({ data: f.buffer });
  }
  heard(label, id, text) {
    if (label === 'meters') { (this.confirmed ??= []).push([id, text]); return; }
    if (label === 'live') {
      const m = JSON.parse(text);
      this.live.push(m);
      if (m.type === 'rtc_open')
        this.tell('live', m.token === 'bad' ? { type: 'rtc_refused', status: 401 } : { type: 'rtc_opened' });
      return;
    }
    const line = text.indexOf('\n');
    const head = JSON.parse(text.slice(0, line));
    this.log.push({ ...head, body: text.slice(line + 1), raw: text });
    this.most = Math.max(this.most, ++this.open);
    const answer = () => { this.open--; this.tell('rest', `{"status":200,"type":"application/json"}\n{"url":"${head.url}"}`, id); };
    if (world.hold) (this.held ??= []).push(answer); else setTimeout(answer, 1);
  }
  close() { this.closed = true; clearInterval(this.tick); }
}
class FakeWs {
  constructor(url) { this.url = url; setTimeout(() => this.onopen?.(), 1); }
  send(text) {
    const m = JSON.parse(text);
    world.asked = { url: this.url, ...m };
    setTimeout(() => {
      if (world.closeWith) this.onclose?.({ code: world.closeWith });
      else this.onmessage?.({ data: JSON.stringify({ box: `answer|${m.session}|${JSON.stringify(world.busy ? { type: 'busy' } : { type: 'answer', sdp: 'a' })}` }) });
    }, 1);
  }
  close() {}
}
globalThis.RTCPeerConnection = FakePc;
globalThis.WebSocket = FakeWs;
const secret = { room: 'ROOM',
  seal: (kind, session, plain) => `${kind}|${session}|${plain}`,
  open: (kind, session, box) => box.startsWith(`${kind}|${session}|`) ? box.slice(kind.length + session.length + 2) : null };
const link = (more = {}) => L.createPeerLink({ matchmaker: 'wss://m.example/', stun: [], secret: async () => secret,
  silentMs: 150, giveUpMs: 1200, connectMs: 800, gatherMs: 50, ...more });
// The server hangs up on the last test's connections, or its link would go on replacing them.
const fresh = () => { for (const c of world.conns) c.ch.live.onclose?.(); Object.assign(world, { conns: [], closeWith: 0, busy: false, hold: false }); };
function open(l, token = 'tok') {
  const s = l.openSocket(token);
  const seen = { open: 0, close: [], quiet: [], got: [] };
  s.onopen = () => seen.open++;
  s.onclose = e => seen.close.push([e.code, e.reason ?? '']);
  s.onquiet = q => seen.quiet.push(q);
  s.onmessage = e => seen.got.push(JSON.parse(e.data));
  return { s, seen };
}

// ---- Frames -----------------------------------------------------------------
{
  const text = 'ä'.repeat(20_000);
  const frames = L.toFrames(7, text);
  eq(frames.length, 3, '40 KB are three frames');
  eq(frames.map(f => f[0]), [1, 1, 0], 'only the last one ends it');
  const got = [];
  const read = L.frameReader((id, t) => got.push([id, t === text]));
  const other = L.toFrames(8, 'x');
  read(frames[0].buffer); read(other[0].buffer); read(frames[1].buffer); read(frames[2].buffer);
  eq(got, [[8, false], [7, true]], 'messages may alternate, and letters may be cut in two');
  eq(L.toFrames(1, '').length, 1, 'an empty message is one frame');
}

// ---- A request --------------------------------------------------------------
{
  fresh();
  const l = link();
  const r = await l.fetch('/api/project', { method: 'PATCH', body: '{"a":1}', headers: { authorization: 'Bearer T' } });
  eq([r.status, r.ok, await r.json()], [200, true, { url: '/api/project' }], 'answers like fetch()');
  const sent = world.conns[0].log[0];
  eq([sent.method, sent.token, sent.body], ['PATCH', 'T', '{"a":1}'], 'with the method, the token and the body');
  check(sent.raw.startsWith('{"method":'), 'the method comes first');
  check(Math.abs(sent.at - serverNow()) < 300, 'and the time by the server\'s clock');
  eq(world.asked.url, 'wss://m.example/v1/rooms/ROOM/guest', 'joins the room of the code');
  await Promise.all([l.fetch('/a'), l.fetch('/b')]);
  eq(world.conns.length, 1, 'everything over one connection');
  eq((await l.fetch('/api/upload', { method: 'POST', body: new FormData() })).status, 403, 'files are not sent');
  eq((await l.fetch('/x', { method: 'POST', body: 'x'.repeat(1024 * 1024 + 1) })).status, 413, 'nor too much');
}
{
  fresh();
  let release;
  const l = link({ secret: () => new Promise((r) => { release = () => r(secret); }) });
  const go = l.fetch('/api/transport/next', { method: 'POST' });
  await sleep(300);
  release();
  await go;
  const late = serverNow() - world.conns[0].log[0].at;
  check(late > 290, `a command waiting for a connection keeps its time (${late.toFixed(0)} ms)`);
}
{
  fresh();
  world.hold = true;
  const l = link();
  const all = Array.from({ length: 80 }, (_, i) => l.fetch(`/api/waveform/${i}`));
  await until(() => world.conns[0]?.log.length >= 24);
  await sleep(20);
  const c = world.conns[0];
  eq(c.log.length, 24, 'at most 24 at once');
  void l.fetch('/api/transport/stop_all', { method: 'POST' });
  check(await until(() => c.log.at(-1).url.endsWith('stop_all'), 200), 'a Stop doesn\'t queue behind them');
  world.hold = false;
  for (const answer of c.held) answer();
  await Promise.all(all);
  check(c.most <= 25, `all are answered in the end (${c.most})`);
}

// ---- No connection ----------------------------------------------------------
for (const [code, problem] of [[4404, 'offline'], [4429, 'busy'], [1006, 'unreachable']]) {
  fresh();
  world.closeWith = code;
  const { seen } = open(link());
  await until(() => seen.close.length);
  eq(seen.close, [[1006, problem]], `closed with ${code}`);
}
{
  fresh();
  world.busy = true;
  eq(await link().fetch('/x').catch(e => e.problem), 'busy', 'the server is full');
}

// ---- The live socket --------------------------------------------------------
{
  fresh();
  const l = link();
  const { s, seen } = open(l);
  eq(s.readyState, 0, 'connecting');
  await until(() => seen.open);
  eq([s.readyState, seen.open], [1, 1], 'open');
  const c = world.conns[0];
  c.tell('live', { type: 'cue_state', cue_id: 'c' });
  c.tell('meters', { type: 'meters' }, 41);
  c.tell('live', { type: 'doc_patch', name: 'a cue called "rtc_clock"' });
  eq(seen.got.map(m => m.type), ['cue_state', 'meters', 'doc_patch'], 'brings live messages and levels, not the clock');
  eq(c.confirmed, [[41, '']], 'and confirms the levels');
  s.send('{"type":"play","item_uuid":"u"}');
  check(Math.abs(c.live.at(-1).at - serverNow()) < 300 && c.live.at(-1).item_uuid === 'u', 'commands say when they were given');
  s.close();
  check(c.closed, 'closing it ends the connection');
}
{
  fresh();
  const l = link();
  const { seen } = open(l, 'bad');
  await until(() => seen.close.length);
  eq(seen.close, [[1008, '']], 'a wrong token reads like a policy close');
  eq([(await l.fetch('/api/auth/login', { method: 'POST' })).status, world.conns.length], [200, 1],
    'signing in uses the connection that is there');
}

// ---- The network goes away --------------------------------------------------
{
  fresh();
  const l = link();
  const { s, seen } = open(l);
  await until(() => seen.open);
  world.closeWith = 1006;                            // no internet at all
  const c = world.conns[0];
  c.dead = true;
  check(await until(() => seen.quiet.length), 'silence is reported');
  await sleep(100);
  c.dead = false;
  check(await until(() => seen.quiet.length === 2), 'and that it is back');
  eq([seen.quiet, seen.close, s.readyState], [[true, false], [], 1], 'on the same connection');
}
{
  fresh();
  const l = link();
  const { s, seen } = open(l);
  await until(() => seen.open);
  const old = world.conns[0];
  old.dead = true;
  s.send('{"type":"stop","cue_id":"c"}');
  s.send('{"type":"stop_current"}');
  s.send('{"type":"play","cue_id":"c"}');
  const results = Promise.allSettled([
    l.fetch('/api/transport/stop_all', { method: 'POST' }),
    l.fetch('/api/project/header'),
    l.fetch('/api/transport/next', { method: 'POST' }),
  ]);
  check(await until(() => seen.close.length), 'a new connection takes over');
  eq([seen.close[0][0], old.closed], [l.replacedCode, true], 'the old one is over');
  eq((await results).map(r => r.status), ['fulfilled', 'fulfilled', 'rejected'],
    'Stop and reading are repeated, GO is not');
  const now = world.conns.at(-1);
  eq(now.log.map(r => r.url), ['/api/transport/stop_all', '/api/project/header'], 'exactly those');
  const again = open(l);
  await until(() => again.seen.open);
  eq(now.live.map(m => m.type), ['rtc_open', 'stop'], 'of the live commands only the Stop that can\'t hit another cue');
}
{
  fresh();
  const l = link({ silentMs: 10_000 });
  const { seen } = open(l);
  await until(() => seen.open);
  l.check();
  await sleep(100);
  eq(seen.quiet, [], 'a look at a working connection changes nothing');
}
{
  fresh();
  const l = link();
  const { seen } = open(l);
  await until(() => seen.open);
  world.closeWith = 1006;
  world.conns[0].dead = true;
  check(await until(() => seen.close.length, 4000), 'after a while it is given up');
  eq(seen.close[0][0], 1006, 'as a lost connection');
}
{
  fresh();
  const l = link();
  const { seen } = open(l);
  await until(() => seen.open);
  world.conns[0].tell('live', { type: 'rtc_closed', reason: 'access ended' });
  eq(seen.close, [[1006, '']], 'the server says goodbye');
}

// ---- What may be said twice ---------------------------------------------------
for (const [m, p, want] of [['GET', '/api/project', true], ['PATCH', '/api/project/items/x', true],
  ['POST', '/api/project/items/x/stop', true], ['POST', '/api/transport/panic?x=1', true],
  ['POST', '/api/project/items/x/play', false], ['POST', '/api/transport/next', false],
  ['POST', '/api/transport/stop_current', false], ['DELETE', '/api/preview', false]])
  eq(L.mayRepeat(m, p), want, `${m} ${p}`);

// ---- An edited cue --------------------------------------------------------------
{
  const cue = { uuid: 'u', index: [1], volume: 1, color: '#fff', mediaServerPath: '/x.wav', events: [] };
  eq(P.peerItemPatch(cue, { ...cue, volume: 0.5, index: [2] }), { patch: { volume: 0.5 }, refused: false }, 'only what changed');
  eq(P.peerItemPatch(cue, { ...cue, mediaServerPath: '/y.wav' }), { patch: null, refused: true }, 'not its file');
  eq(P.peerItemPatch(cue, { ...cue, events: [{}], color: '#000' }), { patch: { color: '#000' }, refused: true }, 'nor its events');
  eq(P.peerItemPatch({ ...cue, children: [1] }, { ...cue, children: undefined }), { patch: null, refused: false }, 'a group\'s contents are not its own');
  eq(P.peerItemPatch(cue, { uuid: 'u' }).patch, null, 'a field that is gone is not sent as null');
  const cpp = fs.readFileSync(path.join(here, '..', '..', 'server', 'src', 'core', 'peer_policy.cpp'), 'utf8');
  const allowed = [...cpp.split('bool cue_edit(')[1].split('return')[0].matchAll(/\{"(\w+)", \w+\}/g)].map(m => m[1]);
  eq(allowed.sort(), [...P.SENT].sort(), 'the server allows exactly the fields that are sent');
}

fresh();
fs.rmSync(tmp, { recursive: true, force: true });
console.log(failures ? `\n${failures} FAILED, ${passes} passed` : `\nALL ${passes} PASSED`);
process.exit(failures ? 1 : 0);
