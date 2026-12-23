// ============================================================================
// peer_protocol.hpp — what goes over the WebRTC data channels
// ============================================================================
// The browser opens three channels:
//
//   live    reliable, ordered   commands and state, the messages /ws carries
//   rest    reliable, ordered   API requests and their answers
//   meters  may lose messages   levels and spectrum
//
// Every data channel message is one binary frame, in both directions:
//
//   byte 0      1 if more frames of this message follow, else 0
//   bytes 1-4   message id, big-endian
//   the rest    up to 16 KiB of the message
//
// Frames of several messages may be mixed on one channel, so a small answer
// doesn't wait for a big one. On `rest` an answer has its request's id.
//
// A `rest` message is one line of JSON, a line break, and the body:
//   request  {"method":"POST","url":"/api/...","token":"...","at":123}
//   answer   {"status":200,"type":"application/json"}
// A request that begins with exactly {"method":"GET" may be answered out of
// order. All others are carried out in the order they came.
//
// On `live` every message is JSON. The browser starts with
//   {"type":"rtc_open","token":"..."}
// and is answered {"type":"rtc_opened"} or {"type":"rtc_refused","status":401}.
// {"type":"rtc_closed","reason":"..."} is the last thing the server says.
//
// On `meters` the ids count up, and the browser sends a frame with the same id and
// nothing in it for each message it got. The server keeps only a few on the way:
// on a weak connection, seconds of old levels would otherwise queue up ahead of
// everything else.
//
// No late GO: after a signal dropout, a command can arrive long after it was
// given. The server says what time it is, {"type":"rtc_clock","now":123}, once
// a second. The browser counts on from the last one it got and writes the
// result into "at". A command that starts something is only carried out while
// it is fresh; stopping always works.
//
// Pure logic: no sockets. See docs/WEBRTC_REMOTE_PLAN.md.
// ============================================================================
#pragma once

#include <cstddef>
#include <cstdint>
#include <optional>
#include <string>
#include <string_view>
#include <unordered_map>

namespace liveplay::core {

inline constexpr std::size_t kPeerFrameHeader  = 5;
inline constexpr std::size_t kPeerFramePayload = 16 * 1024;
// A request's body is limited separately; this leaves room for its first line.
inline constexpr std::size_t kPeerMessageMax   = 1024 * 1024 + 16 * 1024;
// How long after it was given a command may still start something.
inline constexpr std::int64_t kPeerCommandMaxAgeMs = 2000;

struct PeerMessage {
    std::uint32_t id = 0;
    std::string   data;
};

std::string make_peer_frame(std::uint32_t id, bool more, std::string_view payload);

// Puts frames back together, one per channel.
class PeerFrameReader {
public:
    // A whole message, or nullopt while there is more to come. After anything
    // that isn't in order broken() is true for good: hang up.
    std::optional<PeerMessage> push(std::string_view frame);
    bool broken() const { return broken_; }

private:
    std::unordered_map<std::uint32_t, std::string> partial_;
    std::size_t                                    held_   = 0;
    bool                                           broken_ = false;
};

// Is this only good while it is fresh? True for what starts, resumes or moves something.
// False for stopping, for levels and for everything that only sets a value.
bool peer_request_expires(std::string_view method, std::string_view path);
bool peer_message_expires(std::string_view type);

} // namespace liveplay::core
