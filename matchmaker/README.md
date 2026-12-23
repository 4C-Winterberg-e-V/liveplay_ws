# LivePlay matchmaker

Introduces a browser to a LivePlay server so that the two can connect directly
over WebRTC ([the plan](../docs/WEBRTC_REMOTE_PLAN.md)). It passes on one sealed
message each way. It can't read them and never sees the join code, only the room
derived from it.

It is a Cloudflare Worker with one Durable Object per room. **It isn't deployed
anywhere yet**; it runs on your own machine, without an account:

```sh
npm ci
npm run dev      # http://127.0.0.1:8787
npm test         # starts its own copies; takes about a minute
npm run types
```

Needs Node 22.18 or newer.

## Messages

Both sides open a WebSocket and send JSON. `<room>` is 22 base64url characters.

| Path | Who | Sends | Receives |
|---|---|---|---|
| `/v1/rooms/<room>/host` | the LivePlay server, stays connected | `{type:"host", token}` first, later `{type:"answer", guest, box}` | `{type:"ready"}`, `{type:"offer", guest, session, box}` |
| `/v1/rooms/<room>/guest` | a browser, one attempt | `{type:"offer", session, box}` once | `{type:"answer", box}`, then it is closed |

- `token`: 32 random bytes in base64url, made by the server.
- `session`: a random name the browser gives this attempt. It is bound into both
  boxes, so an old answer doesn't open.
- `box`: the sealed WebRTC offer or answer. The format is in
  [`join_code.hpp`](../server/include/liveplay/core/join_code.hpp).
- The text `ping` is answered with `pong` without waking the room.

| Close code | Meaning |
|---|---|
| 1000 | done |
| 4400 | a message that doesn't belong here |
| 4403 | the room belongs to another server |
| 4404 | no server is connected to this room |
| 4408 | nothing happened for 30 seconds |
| 4409 | the same server connected again |
| 4429 | too many attempts at once, try again shortly |

## Limits

- One server per room. The first one to connect keeps the room, by its token,
  until it has been away for 45 to 90 days.
- Messages up to 32 K characters.
- 8 browsers waiting per room.
- 20 offers to a server at once, then one every 3 seconds.
- 60 connections per minute from one address.

The only thing stored is the hash of the server's token and when the room is
free again.

`JOIN_ORIGINS` in `wrangler.jsonc` names the pages that may ask to join. It is
empty for now, which allows any; set it before deploying.
