// The matchmaker as Wrangler runs it locally (workerd, the real runtime).
// Two copies: one with the limit per address as it ships, one without, since
// every test comes from the same address.
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { after, before, describe, test } from 'node:test';
import { setTimeout as sleep } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import WebSocket from 'ws';
import { sodium, joinCode } from './support.mjs';

const root = fileURLToPath(new URL('..', import.meta.url));
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'matchmaker-'));
const running = [];

const freePort = () => new Promise(resolve => {
  const s = net.createServer().listen(0, '127.0.0.1', () => {
    const { port } = s.address();
    s.close(() => resolve(port));
  });
});

async function start(name, { limit, vars = [] }) {
  const text = fs.readFileSync(path.join(root, 'wrangler.jsonc'), 'utf8');
  const config = path.join(root, `.wrangler-test-${name}.jsonc`);
  const changed = limit ? text.replace('"limit": 60', `"limit": ${limit}`) : text;
  if (limit) assert.notEqual(changed, text);
  fs.writeFileSync(config, changed);
  const port = await freePort();
  const child = spawn(process.execPath, [
    path.join(root, 'node_modules/wrangler/bin/wrangler.js'), 'dev', '--local', '-c', config,
    '--ip', '127.0.0.1', '--port', String(port), '--inspector-port', String(await freePort()),
    '--persist-to', path.join(tmp, name), ...vars.flatMap(v => ['--var', v]),
  ], { cwd: root, detached: true, env: { ...process.env, WRANGLER_SEND_METRICS: 'false', CI: '1' } });
  let log = '';
  child.stdout.on('data', d => { log += d; });
  child.stderr.on('data', d => { log += d; });
  running.push({ child, config });
  for (let i = 0; i < 120; ++i) {
    try {
      if ((await fetch(`http://127.0.0.1:${port}/`)).status === 404) return `127.0.0.1:${port}`;
    } catch { /* not up yet */ }
    await sleep(250);
  }
  throw new Error(`wrangler did not start:\n${log}`);
}

let open;      // no practical limit per address
let shipped;   // as it ships, and only for one page
before(async () => {
  [open, shipped] = await Promise.all([
    start('open', { limit: 100000 }),
    start('shipped', { vars: ['JOIN_ORIGINS:https://join.example https://other.example'] }),
  ]);
});
after(() => {
  for (const { child, config } of running) {
    try { process.kill(-child.pid, 'SIGKILL'); } catch { /* gone */ }
    fs.rmSync(config, { force: true });
  }
  fs.rmSync(tmp, { recursive: true, force: true });
});

const room = () => randomBytes(16).toString('base64url');
const token = () => randomBytes(32).toString('base64url');
const session = () => randomBytes(16).toString('base64url');

// One socket, with everything it was sent and how it ended.
class Peer {
  constructor(url, options) {
    this.inbox = [];
    this.waiting = [];
    this.ws = new WebSocket(url, options);
    this.opened = new Promise((resolve, reject) => {
      this.ws.on('open', resolve);
      this.ws.on('unexpected-response', (_, res) => { reject(new Error(String(res.statusCode))); this.ws.terminate(); });
      this.ws.on('error', reject);
    });
    this.opened.catch(() => {});
    this.closed = new Promise(resolve => this.ws.on('close', code => resolve(code)));
    this.ws.on('message', m => {
      const w = this.waiting.shift();
      w ? w(String(m)) : this.inbox.push(String(m));
    });
  }
  async send(m) {
    await this.opened;
    this.ws.send(typeof m === 'string' || Buffer.isBuffer(m) ? m : JSON.stringify(m));
  }
  next(ms = 5000) {
    if (this.inbox.length) return Promise.resolve(this.inbox.shift());
    return Promise.race([
      new Promise(resolve => this.waiting.push(resolve)),
      this.closed.then(code => { throw new Error(`closed with ${code}`); }),
      sleep(ms, undefined, { ref: false }).then(() => { throw new Error('nothing arrived'); }),
    ]);
  }
  async json() { return JSON.parse(await this.next()); }
}
const guest = (r, at = open) => new Peer(`ws://${at}/v1/rooms/${r}/guest`);
async function host(r, t = token(), at = open) {
  const p = new Peer(`ws://${at}/v1/rooms/${r}/host`);
  await p.send({ type: 'host', token: t });
  assert.deepEqual(await p.json(), { type: 'ready' });
  return p;
}
async function offer(r, box = 'Ym94') {
  const g = guest(r);
  await g.send({ type: 'offer', session: session(), box });
  return g;
}

describe('the matchmaker', { concurrency: true, timeout: 90_000 }, () => {
  test('only answers WebSockets on rooms', async () => {
    const r = room();
    for (const [p, status] of [['/', 404], ['/v1/rooms/short/host', 404], [`/v1/rooms/${r}/spy`, 404],
                               [`/v1/rooms/${r}/host/x`, 404], [`/v1/rooms/${r}/host`, 426]])
      assert.equal((await fetch(`http://${open}${p}`)).status, status, p);
  });

  test('browser and server exchange sealed messages', async () => {
    const code = 'XHF4-SD45-45DH';
    const [server, browser] = [code, code.toLowerCase()].map(c => joinCode.deriveJoinSecret(sodium, c));
    const h = await host(server.room);
    const g = guest(browser.room);
    const attempt = session();
    await g.send({ type: 'offer', session: attempt, box: browser.seal('offer', attempt, 'my offer') });
    const got = await h.json();
    assert.deepEqual(Object.keys(got).sort(), ['box', 'guest', 'session', 'type']);
    assert.equal(server.open('offer', got.session, got.box), 'my offer');
    await h.send({ type: 'answer', guest: got.guest, box: server.seal('answer', got.session, 'my answer') });
    const answer = await g.json();
    assert.equal(browser.open('answer', attempt, answer.box), 'my answer');
    // What a dishonest matchmaker could try instead.
    assert.equal(browser.open('answer', attempt, got.box), null, 'the offer sent back');
    const late = server.seal('answer', session(), 'my answer');
    assert.equal(browser.open('answer', attempt, late), null, 'the answer to another attempt');
    assert.equal(await g.closed, 1000);
  });

  test('says when no server is there', async () => {
    assert.equal(await guest(room()).closed, 4404);
    const r = room();
    const h = await host(r);
    h.ws.close();
    await h.closed;
    assert.equal(await guest(r).closed, 4404, 'after it left');
  });

  test('a room belongs to the first server, which may come back', async () => {
    const r = room();
    const mine = token();
    const first = await host(r, mine);
    const thief = new Peer(`ws://${open}/v1/rooms/${r}/host`);
    await thief.send({ type: 'host', token: token() });
    assert.equal(await thief.closed, 4403);
    const again = await host(r, mine);
    assert.equal(await first.closed, 4409);
    await offer(r);
    assert.equal((await again.json()).type, 'offer', 'offers go to the new socket');
    again.ws.close();
    await again.closed;
    const late = new Peer(`ws://${open}/v1/rooms/${r}/host`);
    await late.send({ type: 'host', token: token() });
    assert.equal(await late.closed, 4403, 'also while the server is away');
  });

  test('rooms and guests stay apart', async () => {
    const [r1, r2] = [room(), room()];
    const [h1, h2] = [await host(r1), await host(r2)];
    const a = await offer(r1, 'YQ');
    const forA = await h1.json();
    const b = await offer(r1, 'Yg');
    const forB = await h1.json();
    assert.equal(forA.box, 'YQ');
    assert.notEqual(forA.guest, forB.guest);
    await h2.send({ type: 'answer', guest: forA.guest, box: 'ZXZpbA' });
    await h1.send({ type: 'answer', guest: forB.guest, box: 'Zm9yIGI' });
    assert.equal((await b.json()).box, 'Zm9yIGI');
    await h1.send({ type: 'answer', guest: forA.guest, box: 'Zm9yIGE' });
    assert.equal((await a.json()).box, 'Zm9yIGE', 'nothing from the other room');
    await h1.send({ type: 'answer', guest: forA.guest, box: 'YWdhaW4' });
    await h1.send('ping');
    assert.equal(await h1.next(), 'pong', 'an answer to nobody is no reason to hang up');
  });

  test('hangs up on anything it does not expect', async () => {
    const r = room();
    const h = await host(r);
    const s = session();
    for (const m of ['', 'x', '[]', 'null', '{}', Buffer.from('{}'), { type: 'answer', guest: 'x', box: 'YQ' },
                     { type: 'offer', session: s }, { type: 'offer', session: 'short', box: 'YQ' },
                     { type: 'offer', session: s, box: 'not base64!' }, { type: 'offer', session: s, box: 7 },
                     { type: 'offer', session: s, box: 'A'.repeat(33 * 1024) }]) {
      const g = guest(r);
      await g.send(m);
      assert.equal(await g.closed, 4400, JSON.stringify(m).slice(0, 60));
    }
    const twice = await offer(r);
    await twice.send({ type: 'offer', session: s, box: 'YQ' });
    assert.equal(await twice.closed, 4400, 'a second offer');
    for (const m of [{ type: 'host' }, { type: 'host', token: 'short' }, { type: 'offer', session: s, box: 'YQ' }]) {
      const p = new Peer(`ws://${open}/v1/rooms/${r}/host`);
      await p.send(m);
      assert.equal(await p.closed, 4400, JSON.stringify(m));
    }
    assert.equal(h.ws.readyState, WebSocket.OPEN, 'the server is not disturbed');
  });

  test('limits how many wait and how fast offers come', async () => {
    const r = room();
    const h = await host(r);
    const idle = Array.from({ length: 8 }, () => guest(r));
    await Promise.all(idle.map(g => g.opened));
    assert.equal(await guest(r).closed, 4429, 'the ninth to wait');
    await h.send('ping');
    assert.equal(await h.next(), 'pong');
    for (const g of idle) g.ws.close();
    await Promise.all(idle.map(g => g.closed));

    let passed = 0;
    let busy = 0;
    for (let i = 0; i < 26; ++i) {
      const g = await offer(r);
      const what = await Promise.race([h.json(), g.closed]);
      if (what === 4429) { ++busy; continue; }
      ++passed;
      await h.send({ type: 'answer', guest: what.guest, box: 'YQ' });
      await g.closed;
    }
    assert.ok(passed >= 20 && passed <= 24 && busy >= 2, `${passed} passed, ${busy} refused`);
  });

  test('forgets nothing while idle, and gives up after 30 seconds', async () => {
    const r = room();
    const h = await host(r);
    const g = await offer(r, 'aWRsZQ');
    const { guest: id } = await h.json();
    const silent = guest(r);
    const unnamed = new Peer(`ws://${open}/v1/rooms/${r}/host`);
    const began = Date.now();
    // An idle object is evicted after about ten seconds; the sockets stay.
    await sleep(15_000);
    await h.send({ type: 'answer', guest: id, box: 'bGF0ZQ' });
    assert.equal((await g.json()).box, 'bGF0ZQ');
    assert.deepEqual(await Promise.all([silent.closed, unnamed.closed]), [4408, 4408]);
    const took = Date.now() - began;
    // The close message comes after 30 seconds; locally the runtime can take
    // another ten to let go of the connection itself.
    assert.ok(took > 25_000 && took < 50_000, `${took} ms`);
    assert.equal(h.ws.readyState, WebSocket.OPEN);
  });

  test('as shipped: only the chosen pages, and a limit per address', async () => {
    const r = room();
    const from = origin => new Peer(`ws://${shipped}/v1/rooms/${r}/guest`, origin ? { origin } : {});
    await assert.rejects(from('https://evil.example').opened, /403/);
    await assert.rejects(from('null').opened, /403/);
    assert.equal(await from('https://other.example').closed, 4404);
    assert.equal(await from().closed, 4404, 'the LivePlay server sends no origin');
    // The minute the limit counts may turn over halfway through, so ask for
    // more than two minutes' worth.
    let refused = 0;
    for (let i = 0; i < 130; i += 10)
      await Promise.all(Array.from({ length: 10 }, async () => {
        const p = from();
        await p.opened.catch(e => { assert.match(e.message, /429/); ++refused; });
        p.ws.terminate();
      }));
    assert.ok(refused > 0);
  });
});
