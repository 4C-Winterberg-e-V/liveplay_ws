// The matchmaker: introduces a browser to a LivePlay server so that the two can
// connect directly over WebRTC. It passes on one sealed message each way and is
// then out of the picture. It can't read them, and it never learns the join code.
//
//   GET /v1/rooms/<room>/host    WebSocket, held open by the LivePlay server
//   GET /v1/rooms/<room>/guest   WebSocket, one attempt to join
//
// The messages are in README.md. Each room is one Durable Object.
import { DurableObject } from 'cloudflare:workers';

interface Env {
  ROOMS: DurableObjectNamespace<Room>;
  PER_ADDRESS: RateLimit;
  JOIN_ORIGINS: string;
}

const MAX_MESSAGE = 32 * 1024;        // characters; an offer is about 2 KB
const MAX_GUESTS = 8;                 // waiting for an answer at once
const GUEST_TIMEOUT = 30_000;
// Offers passed on to one server: a burst, and how often one is added.
const OFFER_BURST = 20;
const OFFER_EVERY = 3_000;
// How long a room stays reserved for the server that last held it.
const RESERVED_FOR = 90 * 24 * 60 * 60 * 1000;

const ROOM = /^\/v1\/rooms\/([A-Za-z0-9_-]{22})\/(host|guest)$/;
const TOKEN = /^[A-Za-z0-9_-]{43}$/;
const SESSION = /^[A-Za-z0-9_-]{16,64}$/;
const BOX = /^[A-Za-z0-9_-]+$/;

export default {
  async fetch(request, env): Promise<Response> {
    const url = new URL(request.url);
    const match = ROOM.exec(url.pathname);
    if (!match) return new Response('Not found\n', { status: 404 });
    if (request.headers.get('Upgrade')?.toLowerCase() !== 'websocket')
      return new Response('Expected a WebSocket\n', { status: 426 });

    // A browser can't leave its Origin off; the LivePlay server sends none.
    const origin = request.headers.get('Origin');
    const allowed = env.JOIN_ORIGINS.split(' ').filter(Boolean);
    if (origin && allowed.length && !allowed.includes(origin))
      return new Response('Forbidden\n', { status: 403 });

    const address = request.headers.get('CF-Connecting-IP') ?? 'unknown';
    if (!(await env.PER_ADDRESS.limit({ key: address })).success)
      return new Response('Too many requests\n', { status: 429 });

    return env.ROOMS.get(env.ROOMS.idFromName(match[1]!)).fetch(request);
  },
} satisfies ExportedHandler<Env>;

// What is remembered about a socket. The object can be evicted between two
// messages, so this lives on the socket and not in the object.
type Peer =
  | { role: 'host'; ready: false; since: number }
  | { role: 'host'; ready: true; since: number; offers: number; counted: number }
  | { role: 'guest'; id: string; since: number; offered: boolean };

interface Reservation {
  token: string;   // SHA-256 of the host's token
  until: number;
}

// Close codes the two sides can act on.
const CLOSE = {
  done: 1000,
  badMessage: 4400,
  wrongToken: 4403,
  offline: 4404,
  timeout: 4408,
  replaced: 4409,
  busy: 4429,
} as const;

export class Room extends DurableObject<Env> {
  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env);
    // Answered without waking the object, so an idle room costs nothing.
    ctx.setWebSocketAutoResponse(new WebSocketRequestResponsePair('ping', 'pong'));
  }

  override async fetch(request: Request): Promise<Response> {
    const role = new URL(request.url).pathname.endsWith('/host') ? 'host' : 'guest';
    const { 0: client, 1: server } = new WebSocketPair();
    const now = Date.now();
    const waiting = this.peers().filter(([, p]) => p.role === role && !(p.role === 'host' && p.ready));
    const peer: Peer = role === 'host'
      ? { role, ready: false, since: now }
      : { role, id: crypto.randomUUID(), since: now, offered: false };
    this.ctx.acceptWebSocket(server);
    server.serializeAttachment(peer);
    if (waiting.length >= MAX_GUESTS) this.end(server, CLOSE.busy, 'busy');
    else if (role === 'guest' && !this.host()) this.end(server, CLOSE.offline, 'offline');
    else await this.wakeBy(now + GUEST_TIMEOUT);
    return new Response(null, { status: 101, webSocket: client });
  }

  override async webSocketMessage(ws: WebSocket, data: string | ArrayBuffer): Promise<void> {
    const peer = ws.deserializeAttachment() as Peer;
    const message = typeof data === 'string' && data.length <= MAX_MESSAGE ? parse(data) : null;
    if (!message) return this.end(ws, CLOSE.badMessage, 'bad message');
    if (peer.role === 'guest') return this.onGuest(ws, peer, message);
    if (peer.ready) return this.onAnswer(ws, message);
    return this.onHost(ws, message);
  }

  override webSocketClose(ws: WebSocket, code: number): void {
    // 1005 and 1006 can't be sent.
    try { ws.close(code === 1005 || code === 1006 ? CLOSE.done : code); } catch { /* closed */ }
  }

  // The first server to hold a room keeps it: others who know the code are
  // turned away, or they could pose as the server and collect passwords.
  private async onHost(ws: WebSocket, message: Message): Promise<void> {
    const token = message.type === 'host' ? message.token : undefined;
    if (typeof token !== 'string' || !TOKEN.test(token))
      return this.end(ws, CLOSE.badMessage, 'bad message');
    const hash = await sha256(token);
    const reserved = await this.ctx.storage.get<Reservation>('reservation');
    const now = Date.now();
    if (reserved && reserved.until > now && reserved.token !== hash)
      return this.end(ws, CLOSE.wrongToken, 'this room belongs to another server');
    await this.ctx.storage.put<Reservation>('reservation', { token: hash, until: now + RESERVED_FOR });
    // The same server again, after a dropout the old socket hasn't noticed.
    // Its offers aren't refilled by that.
    const old = this.host();
    const carried = old ? refill(old[1], now) : OFFER_BURST;
    if (old) this.end(old[0], CLOSE.replaced, 'replaced');
    ws.serializeAttachment({ role: 'host', ready: true, since: now, offers: carried, counted: now } satisfies Peer);
    ws.send('{"type":"ready"}');
    await this.wakeBy(now + RESERVED_FOR);
  }

  private onGuest(ws: WebSocket, peer: Peer & { role: 'guest' }, message: Message): void {
    const { type, session, box } = message;
    if (peer.offered || type !== 'offer' || typeof session !== 'string' || !SESSION.test(session) ||
        typeof box !== 'string' || !BOX.test(box))
      return this.end(ws, CLOSE.badMessage, 'bad message');
    const host = this.host();
    if (!host) return this.end(ws, CLOSE.offline, 'offline');
    const now = Date.now();
    const offers = refill(host[1], now);
    if (offers < 1) return this.end(ws, CLOSE.busy, 'busy');
    host[0].serializeAttachment({ ...host[1], offers: offers - 1, counted: now } satisfies Peer);
    ws.serializeAttachment({ ...peer, offered: true } satisfies Peer);
    host[0].send(JSON.stringify({ type: 'offer', guest: peer.id, session, box }));
  }

  private onAnswer(ws: WebSocket, message: Message): void {
    const { type, guest, box } = message;
    if (type !== 'answer' || typeof guest !== 'string' || typeof box !== 'string' || !BOX.test(box))
      return this.end(ws, CLOSE.badMessage, 'bad message');
    const found = this.peers().find(([, p]) => p.role === 'guest' && p.offered && p.id === guest);
    if (!found) return;   // gave up in the meantime
    found[0].send(JSON.stringify({ type: 'answer', box }));
    this.end(found[0], CLOSE.done, 'done');
  }

  // Ends attempts that take too long, and frees rooms nobody came back to.
  override async alarm(): Promise<void> {
    const now = Date.now();
    let next = Infinity;
    for (const [ws, p] of this.peers()) {
      if (p.role === 'host' && p.ready) continue;
      const ends = p.since + GUEST_TIMEOUT;
      if (ends <= now) this.end(ws, CLOSE.timeout, 'timeout');
      else next = Math.min(next, ends);
    }
    const reserved = await this.ctx.storage.get<Reservation>('reservation');
    if (reserved) {
      if (this.host()) reserved.until = Math.max(reserved.until, now + RESERVED_FOR / 2);
      if (reserved.until <= now) await this.ctx.storage.deleteAll();
      else {
        await this.ctx.storage.put('reservation', reserved);
        next = Math.min(next, reserved.until);
      }
    }
    if (next < Infinity) await this.ctx.storage.setAlarm(next);
  }

  private async wakeBy(time: number): Promise<void> {
    const planned = await this.ctx.storage.getAlarm();
    if (planned === null || planned > time) await this.ctx.storage.setAlarm(time);
  }

  // Open sockets only: one that is closing no longer counts.
  private peers(): [WebSocket, Peer][] {
    return this.ctx.getWebSockets()
      .filter(ws => ws.readyState === WebSocket.OPEN)
      .map(ws => [ws, ws.deserializeAttachment() as Peer]);
  }

  private host(): [WebSocket, ReadyHost] | undefined {
    return this.peers().find((e): e is [WebSocket, ReadyHost] => e[1].role === 'host' && e[1].ready);
  }

  private end(ws: WebSocket, code: number, reason: string): void {
    try { ws.close(code, reason); } catch { /* already gone */ }
  }
}

type ReadyHost = Extract<Peer, { role: 'host'; ready: true }>;
type Message = Record<string, unknown>;

function parse(text: string): Message | null {
  try {
    const m: unknown = JSON.parse(text);
    return m && typeof m === 'object' && !Array.isArray(m) ? (m as Message) : null;
  } catch {
    return null;
  }
}

function refill(host: ReadyHost, now: number): number {
  return Math.min(OFFER_BURST, host.offers + (now - host.counted) / OFFER_EVERY);
}

async function sha256(text: string): Promise<string> {
  const hash = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(text));
  return [...new Uint8Array(hash)].map(b => b.toString(16).padStart(2, '0')).join('');
}
