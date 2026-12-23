# vcpkg overlay ports

These take precedence over vcpkg's own ports (`VCPKG_OVERLAY_PORTS` in the
server's [`CMakeLists.txt`](../CMakeLists.txt) and the
[WebRTC probe's](../tests/webrtc/CMakeLists.txt)).

| Port | Why |
|---|---|
| `libdatachannel` | 0.24.9; the baseline has 0.24.3, which lacks several memory-safety fixes. `windows-verify-tls.patch`: upstream skips certificate checks for `wss://` on Windows without failing. The patch checks against the Windows certificate store. |
| `libjuice` | 1.7.6, the version libdatachannel 0.24.9 is released with |

Both are copies of the vcpkg ports of those versions, plus the patch. Drop an
overlay once the baseline has the version (and, for libdatachannel, once
upstream checks certificates on Windows).
