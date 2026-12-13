// Action carts, end-to-end against a running server.
//
// An action cart is a cart-only item of type "action": no audio, only events.
// Pressing it fires its "start" events at once and each "time" event that many
// seconds after the press. This suite listens for OSC on a local UDP port and
// checks, for a cart bound to slot 0:
//   - a press by uuid and by cart slot fires the events, on their delays
//   - end / pause / resume events never fire (an action has no transport)
//   - a second press restarts the sequence instead of doubling it
//   - Stop on the cart, and Stop All, drop what is still waiting
//   - a LivePlay "play-item" action starts a playlist cue, and an action that
//     plays its own cart is refused, not looped
//   - the document keeps the action item as written
//
// No audio device needed: the cue it starts plays whether or not it is heard.
// usage: node cart-actions-e2e.js <port>
const fs    = require('fs');
const os    = require('os');
const path  = require('path');
const dgram = require('dgram');

const PORT = process.argv[2] || '4480';
const BASE = `http://127.0.0.1:${PORT}`;
const DELAY_TOLERANCE_MS = 40;
let failures = 0;
const ok = (name, pass, detail = '') => {
  console.log(`${pass ? 'PASS' : 'FAIL'}  ${name}   ${detail}`);
  if (!pass) failures++;
};
const sleep = ms => new Promise(r => setTimeout(r, ms));
async function rest(p, opts = {}) {
  const r = await fetch(BASE + p, { headers: { 'content-type': 'application/json' }, ...opts });
  const text = await r.text();
  let body; try { body = JSON.parse(text); } catch { body = text; }
  return { status: r.status, body };
}
const post = (p, body = {}) => rest(p, { method: 'POST', body: JSON.stringify(body) });

function writeWav(file, seconds) {
  const rate = 48000, ch = 2, n = rate * seconds;
  const data = Buffer.alloc(n * ch * 2);
  for (let i = 0; i < n; i++) {
    const v = Math.round(Math.sin(2 * Math.PI * 440 * i / rate) * 0.05 * 32767);
    data.writeInt16LE(v, i * 4); data.writeInt16LE(v, i * 4 + 2);
  }
  const h = Buffer.alloc(44);
  h.write('RIFF', 0); h.writeUInt32LE(36 + data.length, 4); h.write('WAVE', 8);
  h.write('fmt ', 12); h.writeUInt32LE(16, 16); h.writeUInt16LE(1, 20); h.writeUInt16LE(ch, 22);
  h.writeUInt32LE(rate, 24); h.writeUInt32LE(rate * ch * 2, 28); h.writeUInt16LE(ch * 2, 32);
  h.writeUInt16LE(16, 34); h.write('data', 36); h.writeUInt32LE(data.length, 40);
  fs.writeFileSync(file, Buffer.concat([h, data]));
}

// The OSC address is all this suite looks at.
function oscAddress(buf) {
  return buf.toString('utf8', 0, buf.indexOf(0));
}

const oscEvent = (id, trigger, address, extra = {}) => ({
  id, trigger, plugin: 'osc', action: 'message', connectionId: 'osc-1',
  options: { address, args: [] }, ...extra,
});

(async () => {
  const osc = [];
  const udp = dgram.createSocket('udp4');
  udp.on('message', m => osc.push({ t: Date.now(), address: oscAddress(m) }));
  await new Promise(r => udp.bind(0, '127.0.0.1', r));
  const oscPort = udp.address().port;
  const at = addr => osc.filter(m => m.address === addr);

  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'lp-cart-actions-'));
  const wav = path.join(dir, 'tone.wav'); writeWav(wav, 5);

  const action = {
    uuid: 'act-1', type: 'action', displayName: 'Scene 2', color: '#3b82f6', index: [-1, 0],
    events: [
      oscEvent('a-now', 'start', '/act/now'),
      oscEvent('a-zero', 'time', '/act/zero', { time: 0 }),
      oscEvent('a-half', 'time', '/act/half', { time: 0.5 }),
      oscEvent('a-one', 'time', '/act/one', { time: 1.0 }),
      oscEvent('a-end', 'end', '/act/end'),
      oscEvent('a-pause', 'pause', '/act/pause'),
      oscEvent('a-off', 'time', '/act/off', { time: 0.1, enabled: false }),
      { id: 'a-play', trigger: 'start', plugin: 'liveplay', action: 'play-item',
        options: { item: 'tone' } },
    ],
  };
  const selfPlay = {
    uuid: 'act-self', type: 'action', displayName: 'Loop me', color: '#ef4444', index: [-1, 1],
    events: [
      oscEvent('s-osc', 'start', '/self/fired'),
      { id: 's-play', trigger: 'start', plugin: 'liveplay', action: 'play-item',
        options: { item: 'act-self' } },
    ],
  };
  const doc = {
    name: 'cart-actions-e2e',
    eventConnections: [
      { id: 'osc-1', name: 'OSC rx', plugin: 'osc', enabled: true,
        config: { host: '127.0.0.1', port: oscPort } },
    ],
    items: [
      { uuid: 'tone', type: 'audio', displayName: 'Tone', mediaServerPath: wav,
        manualStopFade: 0, fadeOutDuration: 0, endBehavior: { action: 'nothing' } },
    ],
    cartOnlyItems: [action, selfPlay],
    cartItems: [
      { slot: 0, itemUuid: 'act-1', index: [-1, 0] },
      { slot: 1, itemUuid: 'act-self', index: [-1, 1] },
    ],
  };
  let r = await rest('/api/project/document', { method: 'PUT', body: JSON.stringify(doc) });
  ok('document accepted', r.status === 200, `status ${r.status}`);
  await sleep(1500);   // the tone decodes in the background

  // ---- a press by uuid ----
  osc.length = 0;
  const t0 = Date.now();
  r = await post('/api/project/items/act-1/play');
  ok('press answers ok', r.status === 200 && r.body.ok === true, JSON.stringify(r.body));
  await sleep(1400);
  const now = at('/act/now')[0];
  ok('start event fires at once', now && now.t - t0 < 150, now ? `+${now.t - t0} ms` : 'missing');
  ok('a 0 s delay fires at once', at('/act/zero').length === 1);
  const base = now ? now.t : t0;
  for (const [addr, sec] of [['/act/half', 0.5], ['/act/one', 1.0]]) {
    const m = at(addr);
    const err = m.length ? (m[0].t - base) - sec * 1000 : NaN;
    ok(`${addr} after its delay`, m.length === 1 && Math.abs(err) <= DELAY_TOLERANCE_MS,
       m.length ? `${err >= 0 ? '+' : ''}${err} ms, ${m.length}x` : 'missing');
  }
  ok('no end / pause events', at('/act/end').length === 0 && at('/act/pause').length === 0);
  ok('disabled event skipped', at('/act/off').length === 0);
  r = await rest('/api/state/summary');
  const playing = (r.body.playing || []).map(p => p.itemUuid);
  ok('LivePlay action started the playlist cue', playing.includes('tone'), playing.join(','));
  ok('the action cart itself is not "playing"', !playing.includes('act-1'));
  await post('/api/transport/stop_all', { fade_ms: 0 });
  await sleep(300);

  // ---- a press by cart slot ----
  osc.length = 0;
  r = await post('/api/transport/cart/0/play');
  ok('cart slot press answers ok', r.status === 200 && r.body.uuid === 'act-1', JSON.stringify(r.body));
  await sleep(1300);
  ok('cart slot press fires every event once',
     ['/act/now', '/act/zero', '/act/half', '/act/one'].every(a => at(a).length === 1),
     osc.map(m => m.address).join(','));
  await post('/api/transport/stop_all', { fade_ms: 0 });
  await sleep(300);

  // ---- a second press restarts the sequence ----
  osc.length = 0;
  await post('/api/project/items/act-1/play');
  await sleep(300);
  const t2 = Date.now();
  await post('/api/project/items/act-1/play');
  await sleep(1400);
  const halves = at('/act/half');
  ok('re-press: delayed event fires once', halves.length === 1, `${halves.length}x`);
  ok('re-press: delay counts from the second press',
     halves.length === 1 && halves[0].t - t2 >= 500 - DELAY_TOLERANCE_MS,
     halves.length ? `+${halves[0].t - t2} ms after the second press` : '');
  ok('re-press: start fires each time', at('/act/now').length === 2);
  await post('/api/transport/stop_all', { fade_ms: 0 });
  await sleep(300);

  // ---- Stop on the cart drops what is waiting ----
  osc.length = 0;
  await post('/api/project/items/act-1/play');
  await sleep(200);
  r = await post('/api/project/items/act-1/stop');
  ok('stop on an action cart answers ok', r.status === 200, JSON.stringify(r.body));
  await sleep(1200);
  ok('stop: waiting events dropped', at('/act/half').length === 0 && at('/act/one').length === 0,
     osc.map(m => m.address).join(','));
  ok('stop: what had fired stays fired', at('/act/now').length === 1);
  await post('/api/transport/stop_all', { fade_ms: 0 });
  await sleep(300);

  // ---- Stop All drops what is waiting ----
  osc.length = 0;
  await post('/api/transport/cart/0/play');
  await sleep(200);
  await post('/api/transport/stop_all', { fade_ms: 0 });
  await sleep(1200);
  ok('Stop All: waiting events dropped', at('/act/half').length === 0 && at('/act/one').length === 0,
     osc.map(m => m.address).join(','));

  // ---- an action that plays its own cart ----
  osc.length = 0;
  r = await post('/api/transport/cart/1/play');
  ok('self-playing cart answers ok', r.status === 200, JSON.stringify(r.body));
  await sleep(800);
  ok('self-playing cart fires once, not in a loop', at('/self/fired').length === 1,
     `${at('/self/fired').length}x`);

  // ---- the document keeps it ----
  r = await rest('/api/project');
  const project = r.body.project || r.body;
  const kept = (project.cartOnlyItems || []).find(i => i.uuid === 'act-1');
  ok('document keeps the action item', kept && kept.type === 'action' &&
     Array.isArray(kept.events) && kept.events.length === action.events.length,
     kept ? `${kept.type}, ${kept.events?.length} events` : 'missing');

  // ---- an unknown uuid is still a 404 ----
  r = await post('/api/project/items/no-such-item/play');
  ok('unknown item still 404', r.status === 404, `status ${r.status}`);

  udp.close();
  fs.rmSync(dir, { recursive: true, force: true });
  console.log(failures ? `\n${failures} FAILED` : '\nALL PASS');
  process.exit(failures ? 1 : 0);
})().catch(e => { console.error(e); process.exit(1); });
