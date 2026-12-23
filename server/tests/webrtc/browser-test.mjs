// A real browser talks to the C++ probe over WebRTC (phase 0 of
// docs/WEBRTC_REMOTE_PLAN.md).
//
//   node browser-test.mjs <probe binary> [chromium|firefox|webkit|safari ...]
//
// The first three run through Playwright, "safari" is the installed Safari
// through safaridriver (macOS, after `sudo safaridriver --enable`).
import { spawn } from 'node:child_process';
import { createServer } from 'node:http';
import { createRequire } from 'node:module';
import { createInterface } from 'node:readline';

const [probePath, ...wanted] = process.argv.slice(2);
if (!probePath) {
  console.error('usage: node browser-test.mjs <probe> [chromium|firefox|webkit|safari ...]');
  process.exit(2);
}
const names = wanted.length ? wanted : ['chromium'];
const sleep = ms => new Promise(r => setTimeout(r, ms));

// ---- In the page -----------------------------------------------------------
// Self-contained: they are sent to the browser as source text.

// Opens the channels and returns the offer once every candidate is in it, so
// that one message each way is enough.
async function pageOffer() {
  const pc = new RTCPeerConnection();
  const ch = {
    live: pc.createDataChannel('live'),
    rest: pc.createDataChannel('rest'),
    meters: pc.createDataChannel('meters', { ordered: false, maxRetransmits: 0 }),
  };
  for (const c of Object.values(ch)) c.binaryType = 'arraybuffer';
  globalThis.probe = { pc, ch };
  await pc.setLocalDescription(await pc.createOffer());
  const until = Date.now() + 5000;
  while (pc.iceGatheringState !== 'complete' && Date.now() < until)
    await new Promise(r => setTimeout(r, 20));
  return pc.localDescription.sdp;
}

async function pageRun(answer) {
  const { pc, ch } = globalThis.probe;
  const within = (p, ms, what) => Promise.race([p,
    new Promise((_, no) => setTimeout(() =>
      no(new Error(`${what}: timed out (${pc.connectionState}, ice ${pc.iceConnectionState})`)), ms))]);
  const next = c => new Promise(r => { c.onmessage = e => r(e.data); });
  const opened = Promise.all(Object.values(ch).map(c => new Promise((yes, no) => {
    if (c.readyState === 'open') return yes();
    c.onopen = yes; c.onerror = no;
  })));
  const out = {};

  const t0 = performance.now();
  await pc.setRemoteDescription({ type: 'answer', sdp: answer });
  await within(opened, 15000, 'connect');
  out.connectMs = Math.round(performance.now() - t0);

  const rtt = [];
  for (let i = 0; i < 50; i++) {
    const t = performance.now();
    const got = next(ch.live);
    ch.live.send('ping ' + i);
    if (await within(got, 5000, 'live') !== 'ping ' + i) throw new Error('live: wrong echo');
    rtt.push(performance.now() - t);
  }
  out.rttMedianMs = +rtt.sort((a, b) => a - b)[25].toFixed(2);

  // Server to browser: 5 MB in 16 KiB pieces, with live messages in between.
  let bytes = 0, liveWorst = 0, end = null;
  const t1 = performance.now();
  const finished = new Promise(r => {
    ch.rest.onmessage = e => {
      if (typeof e.data === 'string') { end = e.data; r(); } else bytes += e.data.byteLength;
    };
  });
  ch.rest.send('get 5000000');
  while (!end && performance.now() - t1 < 20000) {
    const t = performance.now();
    const got = next(ch.live);
    ch.live.send('GO');
    await within(got, 5000, 'live during bulk');
    liveWorst = Math.max(liveWorst, performance.now() - t);
  }
  await within(finished, 1000, 'rest');
  out.downBytes = bytes;
  out.downMs = Math.round(performance.now() - t1);
  out.liveWorstDuringBulkMs = Math.round(liveWorst);

  // Browser to server.
  const piece = new Uint8Array(16384);
  ch.rest.bufferedAmountLowThreshold = 65536;
  for (let i = 0; i < 64; i++) {
    if (ch.rest.bufferedAmount > 262144)
      await within(new Promise(r => { ch.rest.onbufferedamountlow = r; }), 10000, 'upload');
    ch.rest.send(piece);
  }
  const counted = next(ch.rest);
  ch.rest.send('count');
  out.upBytes = Number(await within(counted, 10000, 'count'));

  // Frames may be lost, so count against the sequence numbers. How long the
  // sender took is reported on its own: a slow runner is not a lossy channel.
  let frames = 0, sent = 0, lastAt = performance.now();
  const t2 = lastAt;
  ch.meters.onmessage = e => {
    frames++; sent = Math.max(sent, JSON.parse(e.data).seq + 1); lastAt = performance.now();
  };
  ch.meters.send('start 60');
  while (sent < 60 && performance.now() - lastAt < 1500 && performance.now() - t2 < 15000)
    await new Promise(r => setTimeout(r, 50));
  out.meters = `${frames} of ${sent} in ${Math.round(lastAt - t2)} ms`;
  out.meterFrames = frames;
  out.meterLoss = sent ? +(1 - frames / sent).toFixed(2) : 1;

  const stats = [...(await pc.getStats()).values()];
  const pair = stats.find(s => s.type === 'candidate-pair' && s.state === 'succeeded' && (s.nominated || s.selected));
  const cand = id => stats.find(s => s.id === id);
  if (pair) out.path = `${cand(pair.localCandidateId)?.candidateType} -> ${cand(pair.remoteCandidateId)?.candidateType}`;
  out.maxMessageSize = String(pc.sctp?.maxMessageSize);
  out.userAgent = navigator.userAgent;
  pc.close();
  return out;
}

// ---- The probe -------------------------------------------------------------
function startProbe() {
  const child = spawn(probePath, ['serve'], { stdio: ['pipe', 'pipe', 'inherit'] });
  const waiting = [];
  createInterface({ input: child.stdout }).on('line', line => {
    const msg = JSON.parse(line);
    if (msg.type === 'answer' || msg.type === 'error') waiting.shift()?.(msg);
    else if (msg.connected) console.log(`  probe sees ${msg.local} <-> ${msg.remote}`);
  });
  return {
    answer: offer => new Promise((yes, no) => {
      const t = setTimeout(() => no(new Error('the probe gave no answer')), 15000);
      waiting.push(m => {
        clearTimeout(t);
        m.type === 'answer' ? yes(m.sdp) : no(new Error(m.message));
      });
      child.stdin.write(JSON.stringify({ type: 'offer', sdp: offer }) + '\n');
    }),
    stop: async () => {
      child.stdin.end();
      await Promise.race([new Promise(r => child.once('exit', r)), sleep(8000)]);
      child.kill();
    },
  };
}

// ---- Browsers --------------------------------------------------------------
async function withPlaywright(name, url, use) {
  const browser = await createRequire(import.meta.url)('playwright')[name].launch();
  try {
    const page = await browser.newPage();
    await page.goto(url);
    await use((fn, arg) => page.evaluate(fn, arg));
  } finally {
    await browser.close();
  }
}

async function withSafari(url, use) {
  const port = 4545;
  const driver = spawn('safaridriver', ['-p', String(port)], { stdio: 'inherit' });
  const call = async (method, path, body) => {
    const res = await fetch(`http://127.0.0.1:${port}${path}`,
      { method, body: body ? JSON.stringify(body) : undefined });
    const { value } = await res.json();
    if (!res.ok) throw new Error(value?.message || String(res.status));
    return value;
  };
  let session;
  try {
    for (let i = 0; ; i++) {
      try { await call('GET', '/status'); break; }
      catch (e) { if (i > 30) throw e; await sleep(300); }
    }
    session = (await call('POST', '/session',
      { capabilities: { alwaysMatch: { browserName: 'safari' } } })).sessionId;
    await call('POST', `/session/${session}/timeouts`, { script: 60000 });
    await call('POST', `/session/${session}/url`, { url });
    await use(async (fn, arg) => {
      const r = await call('POST', `/session/${session}/execute/async`, {
        script: `const done = arguments[1];
          (${fn})(arguments[0]).then(v => done({ v }), e => done({ e: String(e) }));`,
        args: [arg ?? null],
      });
      if (r.e) throw new Error(r.e);
      return r.v;
    });
  } finally {
    if (session) await call('DELETE', `/session/${session}`).catch(() => {});
    driver.kill();
  }
}

// ---- Run -------------------------------------------------------------------
const web = createServer((_, res) => res.setHeader('Content-Type', 'text/html')
  .end('<!doctype html><title>probe</title>')).listen(0, '127.0.0.1');
await new Promise(r => web.once('listening', r));
const url = `http://127.0.0.1:${web.address().port}/`;

let failed = 0;
for (const name of names) {
  console.log(`\n== ${name}`);
  const probe = startProbe();
  try {
    await (name === 'safari' ? withSafari : withPlaywright.bind(null, name))(url, async evaluate => {
      const r = await evaluate(pageRun, await probe.answer(await evaluate(pageOffer)));
      console.log(r);
      const bad = [];
      if (r.downBytes !== 5_000_000) bad.push('download incomplete');
      if (r.upBytes !== 64 * 16384) bad.push('upload incomplete');
      if (r.meterFrames < 30 || r.meterLoss > 0.2) bad.push('too few meter frames');
      if (bad.length) throw new Error(bad.join(', '));
      console.log(`  ok ${name}`);
    });
  } catch (e) {
    failed++;
    console.log(`  FAIL ${name}: ${e.message}`);
  } finally {
    await probe.stop();
  }
}
web.close();
process.exit(failed ? 1 : 0);
