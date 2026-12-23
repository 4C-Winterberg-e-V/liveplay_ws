# Plan: control LivePlay over the internet with WebRTC

Status: 23 December 2026, phases 0 to 3 are done. Nothing is
reachable from the internet yet. Based on
`feature/phone-remote` (at bfb8ddb) and the "Web remote" section of the
[roadmap](https://github.com/tdoukinitsas/liveplay/blob/main/ROADMAP.md), which
is discussed in
[issue #97](https://github.com/tdoukinitsas/liveplay/issues/97).

## Goal

Run LivePlay from anywhere in a browser, over a direct, encrypted WebRTC
connection to the show computer. No port forwarding, no domain name and no
tunnel service.

1. An administrator turns internet access on. This needs accounts to be on.
2. LivePlay shows a join code, for example `XHF4-SD45-45DH`. It can be replaced
   at any time.
3. The user opens the join page, enters the code and signs in.
4. The usual phone interface appears.

**Done when** a phone on a mobile network can run a show on a computer behind
an ordinary router, and all tests pass.

## Architecture

```
Phone browser ──(sealed setup messages)── Matchmaker ──── LivePlay server
      └────────── WebRTC data channel, direct and encrypted ──────┘
```

| Part | Technology |
|---|---|
| WebRTC in the server | libdatachannel, 0.24.9 or later |
| WebRTC in the browser | the built-in `RTCPeerConnection` |
| Matchmaker | Cloudflare Worker (TypeScript) and Durable Objects with WebSocket Hibernation |
| Cryptography | libsodium, already in the server; as WASM in the browser (`libsodium-wrappers-sumo`) |
| Address discovery | Cloudflare's STUN server, configurable |
| Relay for strict networks | TURN, prepared but off at first |

Our vcpkg baseline has libdatachannel 0.24.3. Several memory-safety bugs have
been fixed since ([releases](https://github.com/paullouisageneau/libdatachannel/releases)),
so we raise the version.

## Decisions

### Join code

- 12 random characters without I, L, O and U, which gives 60 bits.
- Argon2id derives the room ID and the key from it **separately**. The
  matchmaker only sees the room ID. This differs from the roadmap, where the
  code itself is the room name and the matchmaker could work out the key.
- The setup messages, including the DTLS fingerprint, are sealed with
  XChaCha20-Poly1305, so the matchmaker can't sit in the middle unnoticed.
- The code goes after the `#` in the address, which keeps it out of server
  logs.
- A code doesn't expire. It stays valid until someone replaces it or turns
  remote access off, so nobody loses access in the middle of a show. The code
  alone is never enough: signing in with an account is always required.
- Signed-in people see the code. It is never written to log files or given to API
  tokens. The server doesn't print it to its console either: system services and
  the desktop app often keep that output in a file.

### Connecting to the existing API

- Requests go straight to the existing Crow routes, not through loopback. They
  carry the origin `webrtc:<id>`, so they never count as "this machine"
  (`request_is_local()`).
- **Caution:** `crow::App::handle_full()` doesn't run global middleware, and so
  skips `AuthGuard` (checked in Crow 1.3.2). A single entry point has to call it
  every time.
- **Caution:** `remote_gate_applies()` recognises phones by the `Origin` header,
  which a data channel doesn't send by itself. WebRTC access is recognised by
  its own origin instead, and is always refused while accounts are off.
- For the WebSocket part, an adapter implements `crow::websocket::connection`,
  so broadcasting and sessions can be reused.

### Channels

| Channel | Content | Delivery |
|---|---|---|
| `live` | commands, state | reliable, ordered |
| `rest` | API requests, in 16 KiB chunks | reliable, ordered |
| `meters` | levels, spectrum | may drop, about 10 Hz |

**Protection against a late GO:** after a signal dropout, an old GO command
could fire seconds later. Commands that trigger something therefore expire after
about 2 seconds. Stop is always carried out.

### Permissions over the internet

Running the show is allowed. Files, uploads, accounts, API tokens and server
settings stay blocked in the first version, for administrators too. The exact
list is in [`peer_policy.cpp`](../server/src/core/peer_policy.cpp).

## Phases

### Phase 0: Feasibility

- [x] Build libdatachannel on Windows, macOS (Intel and ARM) and Linux
- [x] Test a connection with Chromium, Firefox and Safari
- [x] Settle certificate checking on Windows

Result: feasible. All four builds work, and Chromium, Firefox and Safari exchange
data with the C++ side over all three channels. The
[probe](../server/tests/webrtc/README.md) and its CI workflow stay as a
regression test. What it taught us:

- libdatachannel turns `wss://` certificate checks off on Windows and only logs a
  warning. Our [overlay port](../server/ports/README.md) checks against the
  Windows certificate store.
- On macOS and Linux the server has to name the system's CA bundle itself.
- Windows needs four more DLLs, about 8 MB. The release build already packs every
  DLL next to the server; to be confirmed when the server links them (phase 3).
- A big answer on `rest` slows `live` down: replies took up to about half a second
  during a 5 MB transfer on a CI machine. Phase 3 needs a smaller `rest` send
  buffer.

Not covered: real networks with routers in between, phones, and a page loaded
from a public `https://` address. Those follow in phases 5 and 6.

### Phase 1: Prepare the server, without WebRTC

- [x] Move the WebSocket logic out of the Crow callbacks
- [x] Add a single API entry point that always runs `AuthGuard`
- [x] Test every restriction on the origin `webrtc:<id>`

Result: `ControlServer` has one way in for requests (`handle_peer_request()`) and
one for the live connection (`open_peer_socket()`). Nothing calls them before
phase 3. The rules that came out of it:

- What a browser on the internet may do is a list of what is **allowed**
  ([`peer_policy.cpp`](../server/src/core/peer_policy.cpp)). A new route stays
  closed to the internet until somebody adds it.
- Changing a cue works, except its file, its events and a group's contents.
  Saving works only to where the show already is, and without sending a whole
  document. Which device a bus plays on can't be changed.
- API tokens are refused altogether.
- Failed sign-ins from the internet count together. A new connection gets a new
  ID, so counting per connection would slow nobody down. The other side of it:
  somebody with the join code can hold up new sign-ins from the internet for 30
  seconds at a time by guessing. Whoever is signed in isn't affected.

For phase 4: the client saves by sending the whole document and draws some
waveforms by file path (`/api/waveform_path`). Over the internet it has to send
an empty save and use `/api/waveform/<cue>`.

### Phase 2: Join code and matchmaker

- [x] Create the code, store it encrypted, revoke and replace it
- [x] Matchmaker with one host per room, size and rate limits and no stored
      content; runs only locally with Wrangler for now
- [x] Shared test vectors for C++ and TypeScript

Result: the parts exist and are tested, but nothing in LivePlay uses them before
phase 3. There is no switch, API route or matchmaker address yet.

- The code and its cryptography are in `server/src/core/join_code.cpp` and
  `client/app/utils/joinCode.ts`. Both are held to
  `server/tests/data/join_vectors.json`. Each direction has its own key, and
  every message is bound to one attempt, so neither can be swapped or replayed.
- `server/src/core/internet_access.cpp` keeps the code, sealed with the key of
  this computer. If the code can't be stored, access isn't turned on.
- The matchmaker is in [`matchmaker/`](../matchmaker/README.md), with its
  messages and limits. The first server to use a room keeps it with a secret
  token. Otherwise somebody who knows the code could pose as the server and
  collect passwords.
- Tested in Cloudflare's own runtime on Linux, not in its cloud. There, the
  limit per address is counted per location and only roughly.

For phase 3: derive the keys away from the audio and API threads (it takes about
0.1 seconds and 64 MB), and take the message names and close codes from the
matchmaker's README.

### Phase 3: WebRTC in the server

- [x] Connection management, channels, a limit on participants, bounded send
      buffers, small enough on `rest` to keep `live` quick
- [x] Sign-in throttling across all WebRTC access; sign-in on the local network
      isn't affected
- [x] Remote access off, accounts off or code replaced: all WebRTC connections
      end immediately

Result: a real browser joins with the code through the local matchmaker, signs in
and runs a show. It is still out of reach for users: there is no public
matchmaker, no join page and no switch in the interface.

- `server/src/net/webrtc_host.cpp` connects to the matchmaker and holds the
  connections. An administrator turns it on with `PATCH /api/internet`, if the
  server was started with `--matchmaker`.
- What goes over the channels is described in
  [`peer_protocol.hpp`](../server/include/liveplay/core/peer_protocol.hpp).
  Phase 4 has to speak it.
- **No late GO** doesn't need synchronised clocks. The server says its time once a
  second and the browser counts on from there. Commands older than 2 seconds are
  refused, and so are commands that don't say when they were given. New commands
  expire too, unless somebody lists them as harmless.
- Up to 16 browsers signed in and 8 signing in. Whoever hasn't signed in after two
  minutes has to join again.
- Counting failed sign-ins per connection or account as well would add nothing: the
  count across all WebRTC access is the strictest of the three.
- Commands from one browser run in the order they came, separately from reading,
  so a slow read doesn't delay a Stop. While 20 MB went out, a round trip on
  `live` took at most about 0.1 seconds on one machine.
- A build folder from before this phase needs no cleaning up, but it was close: its
  cache holds an empty list of overlay ports, which would have built libdatachannel
  without certificate checks on Windows. `CMakeLists.txt` adds ours in any case.

Not covered: real networks, and the STUN server, which the tests leave out.

### Phase 4: Client

- [x] Transport layer with two variants: the existing HTTP/WebSocket and WebRTC;
      almost all network calls are in `useLiveplayServer.ts`
- [x] Reconnect automatically when the network changes (Wi-Fi to mobile data)
- [x] Settings: switch, code, QR code, "Replace code", connected devices; plus
      translations and screenshots

Result: the phone interface runs the same steps over both transports, checked with
a real browser, the local matchmaker and the real server
(`server/tests/e2e/webrtc-ui-e2e.mjs`).

- `client/app/utils/peerLink.ts` looks like `fetch()` and a WebSocket. It is only in
  a build made with `LIVEPLAY_JOIN_MATCHMAKER=wss://…`; the desktop app and the page
  a server serves on its own network contain none of it, nor libsodium.
- The code comes from the part of the address behind `#`, which the QR code carries.
  Entering it by hand is phase 5. Code and sign-in are kept per tab.
- After three seconds of silence a second connection is set up while the first is
  kept, and whichever speaks first is used. Then a Stop is said again, a GO never is.
  A page that comes back to the front or online checks at once.
- A command that came too late is not carried out, and the page says so. A change
  that isn't allowed from the internet is said too and put back. Buttons for files,
  tabs, buses and the computer's settings are not shown there.
- An edited cue is sent as its changed fields only, and saving is done by the server
  from what it has, so the page never names a file.
- The server got `--join-page <url>` for the QR code, and answers
  `GET /api/waveform/<item uuid>` from the waveform stored beside the show.
- The settings section only appears on a server started with `--matchmaker`.
- Translated into German. The other languages show English, like the rest of the
  phone remote pane.

Not covered: a real change between Wi-Fi and mobile data, and Safari. Both are part
of the field test in phase 6.

### Phase 5: Join page

- [x] Separate build under `/liveplay/remote/` with code entry, sign-in and clear
      error messages
- [x] Load the interface only from the page itself, never from the connected
      server; strict Content Security Policy
- [x] Keep the sign-in token per tab and for less than today's 30 days, because
      the page shares its origin with the documentation site
- [x] Show a notice when the server and page versions don't match

Result: `LIVEPLAY_JOIN_MATCHMAKER=wss://… npm run build:remote -w client` makes the
page as static files with relative addresses. It isn't published anywhere: that
needs the matchmaker's address (phase 6). `webrtc-ui-e2e.mjs` goes from typing the
code to GO under `/liveplay/remote/`, locally.

- The matchmaker's address is fixed in the build. A page that took it from a link
  could be pointed at somebody else's.
- The policy is in the HTML, because GitHub Pages sends no headers of ours. It
  allows scripts from the page only, plus the one inline script Nuxt writes, by its
  hash, and WebAssembly for libsodium. The page connects to itself and the
  matchmaker. WebRTC can't be restricted by a policy that browsers follow today.
- `frame-ancestors` only works as a header, so the page itself refuses to start in a
  frame.
- A sign-in over the internet lasts 18 hours. With 24, somebody who signed in for
  one show would be asked again in the middle of the next day's.
- The version notice compares the first two numbers: 2.6.1 and 2.6.3 go together.
- The build leaves out the request to Google Fonts that the styles contain; the icon
  font is in the build anyway.

### Phase 6: Hardening and field test

- [x] Tests with packet loss, high latency, dropped connections and malformed
      messages, followed by a security review
- [x] Make the first visit lighter: the icon font alone is 5 MB, a long wait on a
      weak mobile connection
- [ ] Field test with an iPhone and an Android phone on mobile data
- [x] Documentation and privacy notice: the matchmaker and the STUN provider see
      IP addresses ([guide](REMOTE_OVER_INTERNET.md))

Only the field test is left. It needs a deployed matchmaker and join page, so the
first open decision below has to be made first.

- **Bad networks.** `webrtc-network-e2e.mjs` puts a relay that loses, delays and
  doubles packets between a real browser and the server. Mobile data (50 ± 25 ms,
  2% lost): a start takes about 0.2 s. A very weak signal (150 ± 100 ms, 12%
  lost): up to 1 s, and joining takes about 10 s. At first most starts came too
  late there, because levels queued up ahead of the commands. The browser now
  confirms the levels it gets, and the server keeps only a few on the way.
- **Malformed messages.** `webrtc_host_test.cpp` sends every command and the most
  important requests with wrong, missing and enormous values.
- **Security review.** Nobody got in without the code, or past the list of what
  may be asked for. Found and fixed:
  - The code alone was enough to fill the show computer's memory and disk through
    the log. Lines are now cut and can't be forged, the file is limited while the
    server runs, and whoever keeps asking without signing in is hung up on.
  - A signed-in person could crash the server with a deeply nested message, or
    break the show for everybody with a cue field of the wrong type. Over the
    internet both are refused.
  - Somebody with the code could keep others out, with wrong passwords or by
    taking every place for signing in. Wrong passwords now count per account, and
    whoever has been signing in longest makes room after 20 seconds.
  - A link can lead to somebody else's server. The sign-in now says to compare the
    code first.
- **First visit.** The join page has only the icons and fonts it uses: 0.3 MB
  instead of 5.7 MB. The whole page went from 53 MB to 4.5 MB.

## Risks

- **Not every network allows direct connections.** Older sources, some of them
  vendors, say roughly 10–30% need a relay. There is no solid figure for mobile
  networks. We measure this in phase 6.
- **Chrome may ask for access to the local network.** According to
  [Jamf](https://support.jamf.com/en/articles/12894739-chrome-local-network-access-prompts-with-jamf-trust-ztna),
  this has covered WebRTC since Chrome 146. It only shows on a page from a public
  address, so we test it with the join page in phases 5 and 6.
- **Cost.** The matchmaker should fit the
  [free plan](https://developers.cloudflare.com/durable-objects/platform/pricing/)
  (100,000 requests a day).
  [TURN](https://developers.cloudflare.com/realtime/turn/faq/) is free up to
  1,000 GB a month, then $0.05/GB. Cloudflare's STUN server is free.

## Open decisions

| Question | Recommendation | Needed by |
|---|---|---|
| Who provides the Cloudflare account, and where does the test join page live? | open | phase 6 |
| Do we need TURN, and who runs it? | decide after measuring | after phase 6 |

Who runs the matchmaker and a TURN relay, and whether the join page can live next
to the documentation site, has also been asked in issue #97.

Phases 0 to 5 need no paid services and no new accounts.
