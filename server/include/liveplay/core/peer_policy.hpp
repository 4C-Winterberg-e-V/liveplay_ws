// ============================================================================
// peer_policy.hpp — what a browser on the internet may ask for (WebRTC)
// ============================================================================
// A peer is a browser that reached this server over WebRTC, through a join
// code, from anywhere. Its requests take the same routes as everyone else's,
// under the address "webrtc:<id>" instead of an IP address, so nothing takes
// them for this machine or for the venue network.
//
// A peer may run the show and nothing else: no files, no uploads, no accounts,
// no API tokens, no server settings, not even for an administrator. Unlike
// access_for() this is a list of what IS allowed. A route added later is
// closed to the internet until somebody adds it here.
//
// Pure logic: no Crow, no sockets. AuthGuard (net/control_server.cpp) is what
// enforces it. See docs/WEBRTC_REMOTE_PLAN.md.
// ============================================================================
#pragma once

#include <cstddef>
#include <string>
#include <string_view>

namespace liveplay::core {

// A peer id: 1 to 64 letters, digits, '-' or '_'.
bool valid_peer_id(std::string_view id);

// The address a peer's requests carry. Set by ControlServer only; a socket's
// address is always an IP address, so nobody on the network can claim one.
std::string peer_address(std::string_view id);
bool        is_peer_address(std::string_view address);

// The name failed sign-ins are counted under: the address. A peer gets a new
// one with every connection, so counting that would never slow anybody down.
// Peers are counted by the account they try instead, so somebody guessing one
// account's password doesn't keep everybody else out.
std::string login_throttle_key(std::string_view address, std::string_view account);

// May a peer make this request? `path` is without the query string. The body
// is looked at because some routes that run the show also accept a file path,
// and because a cue's fields are stored as they come: one of the wrong type
// would break the show for everybody.
bool peer_may_request(std::string_view method, std::string_view path, std::string_view body);

// Is this JSON nested deeper than `levels`? Copying or writing it takes a level of
// the stack for each, so a small message can crash the server. Real ones have
// fewer than ten.
bool nested_deeper_than(std::string_view json, int levels);
inline constexpr int kPeerJsonLevels = 32;

// The longest address a peer may ask for.
inline constexpr std::size_t kPeerUrlMax = 2048;

} // namespace liveplay::core
