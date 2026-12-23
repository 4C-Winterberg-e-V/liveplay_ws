// Reaching a LivePlay server over the internet: WebRTC in the shape of what the
// interface already uses, a fetch() and a WebSocket, so useLiveplayServer works
// the same over both. The protocol, with its reasons, is in
// server/include/liveplay/core/peer_protocol.hpp.
//
// When the network changes (Wi-Fi to mobile data) or goes quiet, a second
// connection is set up while the first is kept: whichever speaks first is used.
//
// No Nuxt imports: client/tests/peer-link-tests.mjs runs this as it is.
import type { JoinSecret } from './joinCode';

const PAYLOAD = 16 * 1024;
const MAX_BODY = 1024 * 1024;
// The server takes a limited number of waiting messages from one browser.
const MAX_IN_FLIGHT = 24;

// Why there is no connection:
//   offline      no server is at the matchmaker with this code
//   busy         the server has as many browsers as it takes
//   unreachable  the matchmaker doesn't answer: probably no internet here
//   no_path      both are online, but the two networks let nothing through
export type PeerProblem = 'offline' | 'busy' | 'unreachable' | 'no_path';

export class PeerError extends Error {
  readonly problem: PeerProblem;
  constructor(problem: PeerProblem) {
    super(`no connection over the internet (${problem})`);
    this.problem = problem;
  }
}

export interface PeerLinkOptions {
  matchmaker: string;               // wss://…
  stun: string[];
  secret: () => Promise<JoinSecret>;
  silentMs?: number;                // the server speaks every second
  giveUpMs?: number;
  connectMs?: number;
  gatherMs?: number;
}

// As much of a WebSocket as useLiveplayServer uses.
export interface LiveSocket {
  readonly readyState: number;
  onopen: ((e?: any) => void) | null;
  onclose: ((e: any) => void) | null;
  onerror: ((e: any) => void) | null;
  onmessage: ((e: any) => void) | null;
  // Nothing has been heard for a moment (true), or it is back (false).
  // A WebSocket never calls it.
  onquiet?: ((quiet: boolean) => void) | null;
  send(text: string): void;
  close(): void;
}

export interface PeerLink {
  fetch(path: string, init?: RequestInit): Promise<Response>;
  openSocket(token: string): LiveSocket;
  // Something about the network may have changed: see at once whether the
  // connection still works, rather than after a few seconds.
  check(): void;
  // A socket closed with this code can be opened again straight away.
  readonly replacedCode: number;
}

const REPLACED = 4000;
const now = () => performance.now();
const sleep = (ms: number) => new Promise<void>(r => setTimeout(r, ms));
const json = (status: number, error: string) => new Response(JSON.stringify({ error }),
  { status, headers: { 'Content-Type': 'application/json' } });

export function toFrames(id: number, text: string): Uint8Array<ArrayBuffer>[] {
  const bytes = new TextEncoder().encode(text);
  const out: Uint8Array<ArrayBuffer>[] = [];
  let at = 0;
  do {
    const part = bytes.subarray(at, at + PAYLOAD);
    const f = new Uint8Array(5 + part.length);
    f[0] = at + part.length < bytes.length ? 1 : 0;
    new DataView(f.buffer).setUint32(1, id);
    f.set(part, 5);
    out.push(f);
    at += part.length;
  } while (at < bytes.length);
  return out;
}

// Puts messages together again. Answers to different requests may alternate.
export function frameReader(done: (id: number, text: string) => void): (data: ArrayBuffer) => void {
  const partial = new Map<number, Uint8Array[]>();
  return (data) => {
    if (data.byteLength < 5) return;
    const f = new Uint8Array(data);
    const id = new DataView(data).getUint32(1);
    const parts = partial.get(id) ?? [];
    parts.push(f.subarray(5));
    if (f[0]) { partial.set(id, parts); return; }
    partial.delete(id);
    const whole = new Uint8Array(parts.reduce((n, p) => n + p.length, 0));
    let at = 0;
    for (const p of parts) { whole.set(p, at); at += p.length; }
    done(id, new TextDecoder().decode(whole));
  };
}

// May this be sent a second time when nobody knows whether the first arrived?
// Reading, setting something to a value and stopping, but never starting: a GO
// carried out twice skips a cue.
export function mayRepeat(method: string, path: string): boolean {
  if (method === 'GET' || method === 'PATCH') return true;
  return method === 'POST' && /\/(stop|stop_all|panic|pause)$/.test(path.split('?')[0]!);
}
const LIVE_REPEAT = new Set(['stop', 'stop_all', 'pause']);

interface Waiting {
  text: string;
  repeat: boolean;
  resolve: (r: Response) => void;
  reject: (e: Error) => void;
}

// One WebRTC connection.
class Conn {
  readonly pc: RTCPeerConnection;
  readonly live: RTCDataChannel;
  readonly rest: RTCDataChannel;
  readonly lossy: RTCDataChannel;
  heardAt = now();
  ended = false;
  onlive: (text: string) => void = () => {};
  onend: () => void = () => {};
  onanswer: () => void = () => {};
  readonly waiting = new Map<number, Waiting>();
  // What went out on live lately, in case it has to be said again.
  sent: { at: number; type: string; text: string }[] = [];
  private next = 1;
  // Server clock minus ours, as the announcements of the last minute had it. The
  // highest is the one that spent the least time on the way.
  private offsets: number[] = [];

  constructor(stun: string[]) {
    this.pc = new RTCPeerConnection({ iceServers: stun.length ? [{ urls: stun }] : [] });
    this.live = this.pc.createDataChannel('live');
    this.rest = this.pc.createDataChannel('rest');
    this.lossy = this.pc.createDataChannel('meters', { ordered: false, maxRetransmits: 0 });
    for (const ch of [this.live, this.rest, this.lossy]) {
      ch.binaryType = 'arraybuffer';
      ch.onclose = () => this.end();
    }
    const live = frameReader((_, text) => {
      if (text.includes('"rtc_')) {
        const m = JSON.parse(text);
        if (m.type === 'rtc_clock') {
          this.offsets = [...this.offsets.slice(-59), m.now - now()];
          return;
        }
        if (m.type === 'rtc_closed') { this.end(); return; }
      }
      this.onlive(text);
    });
    this.live.onmessage = (e) => { this.heardAt = now(); live(e.data); };
    const lossy = frameReader((id, text) => {
      // Confirmed, or the server stops sending them (peer_protocol.hpp).
      try { this.lossy.send(toFrames(id, '')[0]!); } catch { /* closing */ }
      this.onlive(text);
    });
    this.lossy.onmessage = (e) => { this.heardAt = now(); lossy(e.data); };
    const rest = frameReader((id, text) => {
      const w = this.waiting.get(id);
      if (!w) return;
      this.waiting.delete(id);
      try {
        const line = text.indexOf('\n');
        const head = JSON.parse(text.slice(0, line));
        const empty = head.status === 204 || head.status === 304;
        w.resolve(new Response(empty ? null : text.slice(line + 1),
          { status: head.status, headers: { 'Content-Type': head.type || 'application/json' } }));
      } catch (e) {
        w.reject(e as Error);
      }
      this.onanswer();
    });
    // Any part of a big answer is a sign of life.
    this.rest.onmessage = (e) => { this.heardAt = now(); rest(e.data); };
  }

  get ready() { return !this.ended && this.offsets.length > 0; }

  // The server's time at `when`, which is ours.
  serverTime(when: number): number {
    return Math.round(when + Math.max(...this.offsets));
  }

  request(w: Waiting) {
    if (this.ended) { w.reject(new PeerError('unreachable')); return; }
    const id = this.next++;
    this.waiting.set(id, w);
    try { for (const f of toFrames(id, w.text)) this.rest.send(f); }
    catch { this.end(); }
  }

  say(text: string) {
    if (this.ended) return;
    const type = JSON.parse(text).type;
    const t = now();
    this.sent = [...this.sent.filter(s => t - s.at < 60_000).slice(-99), { at: t, type, text }];
    // Always {…} with at least a type.
    const timed = `{"at":${this.serverTime(t)},${text.slice(1)}`;
    try { for (const f of toFrames(this.next++, timed)) this.live.send(f); }
    catch { this.end(); }
  }

  // What this connection was asked to do and may not have done, for another.
  leftovers() {
    const requests = [...this.waiting.values()].filter(w => w.repeat);
    for (const [id, w] of this.waiting) if (w.repeat) this.waiting.delete(id);
    const live = this.sent.filter(s => LIVE_REPEAT.has(s.type) && s.at > this.heardAt - 1000).map(s => s.text);
    return { requests, live };
  }

  end() {
    if (this.ended) return;
    this.ended = true;
    for (const ch of [this.live, this.rest, this.lossy]) ch.onclose = ch.onmessage = null;
    this.pc.onconnectionstatechange = null;
    try { this.pc.close(); } catch { /* it never got that far */ }
    for (const w of this.waiting.values()) w.reject(new PeerError('unreachable'));
    this.waiting.clear();
    this.onend();
  }
}

export function createPeerLink(o: PeerLinkOptions): PeerLink {
  const silentMs = o.silentMs ?? 3000;
  const giveUpMs = o.giveUpMs ?? 30_000;
  const connectMs = o.connectMs ?? 15_000;
  const gatherMs = o.gatherMs ?? 3000;

  let current: Conn | null = null;
  let pending: Promise<Conn> | null = null;
  let socket: Socket | null = null;
  let carry: { until: number; texts: string[] } | null = null;   // for the next socket to say first

  // ---- Setting one up -------------------------------------------------------
  async function gathered(pc: RTCPeerConnection) {
    // The offer goes out in one piece. Once the address seen from the internet
    // is known (or any, without a STUN server to ask), whatever else is still
    // being tried is rarely worth waiting for.
    const end = now() + gatherMs;
    let enoughAt = 0;
    pc.onicecandidate = e => {
      if (e.candidate && (!o.stun.length || e.candidate.candidate.includes(' typ srflx'))) enoughAt ||= now();
    };
    while (pc.iceGatheringState !== 'complete' && now() < end && !(enoughAt && now() - enoughAt > 300))
      await sleep(20);
    pc.onicecandidate = null;
  }

  function askMatchmaker(secret: JoinSecret, sdp: string, deadline: number): Promise<string> {
    return new Promise((resolve, reject) => {
      const session = btoa(String.fromCharCode(...crypto.getRandomValues(new Uint8Array(16))))
        .replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
      const ws = new WebSocket(`${o.matchmaker.replace(/\/+$/, '')}/v1/rooms/${secret.room}/guest`);
      const finish = (f: () => void) => {
        clearTimeout(timer);
        ws.onopen = ws.onmessage = ws.onclose = ws.onerror = null;
        try { ws.close(); } catch { /* closed */ }
        f();
      };
      const fail = (p: PeerProblem) => finish(() => reject(new PeerError(p)));
      const timer = setTimeout(() => fail('unreachable'), Math.max(0, deadline - now()));
      ws.onopen = () => ws.send(JSON.stringify({ type: 'offer', session,
        box: secret.seal('offer', session, JSON.stringify({ type: 'offer', sdp })) }));
      ws.onmessage = (e) => {
        let plain: any = null;
        try { plain = JSON.parse(secret.open('answer', session, JSON.parse(e.data).box) ?? 'null'); }
        catch { /* not an answer */ }
        if (plain?.type === 'answer' && typeof plain.sdp === 'string') finish(() => resolve(plain.sdp));
        else if (plain?.type === 'busy') fail('busy');
      };
      ws.onclose = e => fail(e.code === 4404 || e.code === 4408 ? 'offline'
        : e.code === 4429 ? 'busy' : 'unreachable');
    });
  }

  async function build(): Promise<Conn> {
    const secret = await o.secret();
    const deadline = now() + connectMs;
    const c = new Conn(o.stun);
    try {
      await c.pc.setLocalDescription();
      await gathered(c.pc);
      const sdp = await askMatchmaker(secret, c.pc.localDescription!.sdp, deadline);
      await c.pc.setRemoteDescription({ type: 'answer', sdp });
      while (!c.ready) {
        if (c.ended || c.pc.connectionState === 'failed' || now() > deadline) throw new PeerError('no_path');
        await sleep(10);
      }
      return c;
    } catch (e) {
      c.end();
      throw e;
    }
  }

  function adopt(c: Conn) {
    current = c;
    c.onend = () => {
      if (current !== c) return;
      current = null;
      socket?.over(1006);
    };
    c.onanswer = pump;
    c.onlive = text => socket?.hear(text);
    watch(c);
  }

  function ensure(): Promise<Conn> {
    if (current?.ready) return Promise.resolve(current);
    pending ??= build().then(c => { adopt(c); return c; }).finally(() => { pending = null; });
    return pending;
  }

  // ---- Is it still there? ---------------------------------------------------
  let checkedAt = 0;
  function watch(c: Conn) {
    let quietSince = 0;
    let spare = false;
    let tryAt = 0;
    let wait = 1000;
    const timer = setInterval(() => {
      if (c.ended || current !== c) { clearInterval(timer); return; }
      const t = now();
      if (quietSince && c.heardAt > quietSince) {
        quietSince = 0;
        wait = 1000;
        socket?.quiet(false);
      }
      const silent = t - c.heardAt > silentMs || c.pc.connectionState === 'failed' ||
        (checkedAt > c.heardAt && t - checkedAt > Math.min(1500, silentMs));
      if (!quietSince && silent) {
        quietSince = t;
        tryAt = 0;
        socket?.quiet(true);
      }
      if (!quietSince) return;
      if (t - Math.max(c.heardAt, quietSince - silentMs) > giveUpMs) { c.end(); return; }
      // Nobody is looking: wait until somebody does (check() is called then).
      if (spare || t < tryAt || (typeof document !== 'undefined' && document.hidden)) return;
      spare = true;
      build().then((fresh) => {
        // The first one came back, or somebody closed it meanwhile.
        if (current !== c || c.ended || !quietSince || c.heardAt > quietSince) { fresh.end(); return; }
        const left = c.leftovers();
        adopt(fresh);
        for (const w of left.requests) fresh.request(w);
        carry = { until: now() + 10_000, texts: left.live };
        const s = socket;
        c.end();
        pump();
        s?.over(REPLACED);
      }).catch(() => {
        wait = Math.min(wait * 2, 10_000);
        tryAt = now() + wait;
      }).finally(() => { spare = false; });
    }, 250);
  }

  // ---- Requests -------------------------------------------------------------
  const queue: { read: boolean; go: () => void }[] = [];
  const out = { read: 0, write: 0 };
  // Reads and commands separately, as on the server: a page full of waveforms
  // must not keep a Stop waiting.
  function pump() {
    for (let i = 0; i < queue.length;) {
      const kind = queue[i]!.read ? 'read' : 'write';
      if (out[kind] >= MAX_IN_FLIGHT) { ++i; continue; }
      ++out[kind];
      queue.splice(i, 1)[0]!.go();
    }
  }

  async function peerFetch(path: string, init: RequestInit = {}): Promise<Response> {
    const given = now();
    const method = (init.method ?? 'GET').toUpperCase();
    const body = init.body ?? '';
    // Files stay on the show's own network.
    if (typeof body !== 'string') return json(403, 'this is not available over the internet');
    if (new TextEncoder().encode(body).length > MAX_BODY) return json(413, 'too much for one request');
    const token = (new Headers(init.headers).get('Authorization') ?? '').replace(/^Bearer /, '');

    const read = method === 'GET';
    const done = () => { --out[read ? 'read' : 'write']; pump(); };
    await new Promise<void>((go) => { queue.push({ read, go }); pump(); });
    try {
      const c = await ensure();
      return await new Promise<Response>((resolve, reject) => {
        // The method first: that is how the server tells reads apart. The time
        // is when it was asked for, not when there was a connection to send it.
        const head = JSON.stringify({ method, url: path, token, at: c.serverTime(given) });
        c.request({ text: `${head}\n${body}`, repeat: mayRepeat(method, path), resolve, reject });
      });
    } finally {
      done();
    }
  }

  // ---- The live socket ------------------------------------------------------
  class Socket implements LiveSocket {
    readyState = 0;
    onopen: LiveSocket['onopen'] = null;
    onclose: LiveSocket['onclose'] = null;
    onerror: LiveSocket['onerror'] = null;
    onmessage: LiveSocket['onmessage'] = null;
    onquiet: LiveSocket['onquiet'] = null;
    private timer: ReturnType<typeof setTimeout> | undefined;

    constructor(token: string) {
      ensure().then((c) => {
        if (this.readyState !== 0) return;
        this.timer = setTimeout(() => c.end(), connectMs);
        c.say(JSON.stringify({ type: 'rtc_open', token }));
      }).catch((e) => {
        this.over(1006, e instanceof PeerError ? e.problem : '');
      });
    }

    hear(text: string) {
      if (this.readyState === 1 && !text.includes('"rtc_')) { this.onmessage?.({ data: text }); return; }
      const m = JSON.parse(text);
      if (this.readyState === 0 && m.type === 'rtc_opened') {
        clearTimeout(this.timer);
        this.readyState = 1;
        if (carry && now() < carry.until) for (const again of carry.texts) current?.say(again);
        carry = null;
        this.onopen?.();
      } else if (this.readyState === 0 && m.type === 'rtc_refused') {
        // The connection stays: signing in needs it.
        this.over(1008);
      } else if (this.readyState === 1) {
        this.onmessage?.({ data: text });
      }
    }

    quiet(quiet: boolean) { if (this.readyState === 1) this.onquiet?.(quiet); }

    send(text: string) { if (this.readyState === 1) current?.say(text); }

    over(code: number, reason = '') {
      if (this.readyState === 3) return;
      clearTimeout(this.timer);
      this.readyState = 3;
      if (socket === this) socket = null;
      this.onclose?.({ code, reason });
    }

    // The server takes one live session per connection, so this ends both.
    close() {
      if (this.readyState === 3) return;
      const mine = socket === this;
      this.over(1000);
      if (mine) current?.end();
    }
  }

  return {
    fetch: peerFetch,
    openSocket(token) {
      socket?.close();
      return (socket = new Socket(token));
    },
    check() { checkedAt = now(); },
    replacedCode: REPLACED,
  };
}
