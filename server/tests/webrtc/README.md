# WebRTC feasibility probe

Phase 0 of the [WebRTC plan](../../../docs/WEBRTC_REMOTE_PLAN.md). A small program
that answers a browser over WebRTC with
[libdatachannel](https://github.com/paullouisageneau/libdatachannel), and the
tests that go with it. The server's own WebRTC side is
[`webrtc_host.cpp`](../../src/net/webrtc_host.cpp), tested by
`webrtc_host_test.cpp` and `e2e/webrtc-e2e.mjs`.

## Run it

```bash
cmake -S . -B build -G Ninja -DCMAKE_BUILD_TYPE=Release \
  -DCMAKE_TOOLCHAIN_FILE="$VCPKG_ROOT/scripts/buildsystems/vcpkg.cmake"
cmake --build build

./build/liveplay-webrtc-probe selftest
npm install --no-save --no-package-lock --prefix . playwright@1
node browser-test.mjs ./build/liveplay-webrtc-probe chromium firefox safari
```

Safari needs macOS and `sudo safaridriver --enable` once. Playwright's own WebKit
build (`webkit`) never started connecting on the macOS runner; the cause is open.
The installed Safari is what users have, so CI runs that one instead. The
[workflow](../../../.github/workflows/webrtc-probe.yml) runs this on Windows,
macOS (Apple Silicon and Intel) and Linux.

## What it checks

- The three channels of the plan: `live` echoes, `rest` moves 5 MB in 16 KiB
  chunks with a bounded send buffer, `meters` may drop frames.
- `live` still answers while `rest` is busy.
- A peer with the wrong DTLS fingerprint is refused.
- `wss://` refuses a self-signed certificate and accepts a genuine one.

## What the server has to watch out for

- **Certificates on Windows.** Upstream libdatachannel turns `wss://` certificate
  checks off there and only logs a warning. Our
  [overlay port](../../ports/README.md) fixes that.
- **Certificates on macOS and Linux.** The statically linked OpenSSL looks for its
  CA bundle in vcpkg's build directory. The program has to name the system's
  bundle itself (`system_ca_bundle()`).
- **Callbacks inside `send()`.** `onBufferedAmountLow` can run inside `send()`, on
  the same thread. Holding a lock across `send()` that the callback also takes is
  a deadlock.
- **Handlers before channels.** Creating a channel starts gathering at once, so
  the peer connection's handlers have to be set first.
