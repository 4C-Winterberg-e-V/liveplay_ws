// ============================================================================
// webrtc_host.hpp — browsers on the internet, connected over WebRTC
// ============================================================================
// While remote access over the internet is on (core/internet_access.hpp) and
// accounts are on, this holds a connection to the matchmaker and waits for
// browsers that know the join code. It answers their sealed WebRTC offers and
// connects to them directly. What a browser then asks for goes through
// ControlServer's handle_peer_request() and open_peer_socket(), which decide
// what is allowed. The messages are in core/peer_protocol.hpp.
//
// Threads: one worker owns all connections. Each connection has two threads of
// its own that call into ControlServer: one for commands, in the order they
// came, and one for reading, so a slow read never delays a Stop.
// libdatachannel's threads and ControlServer's callbacks only hand over.
//
// See docs/WEBRTC_REMOTE_PLAN.md.
// ============================================================================
#pragma once

#include <chrono>
#include <cstddef>
#include <functional>
#include <memory>
#include <string>

namespace liveplay::core { class InternetAccess; }

namespace liveplay::net {

class ControlServer;

struct WebRtcHostConfig {
    std::string matchmaker;   // "wss://…"; "ws://" only to this computer
    std::string stun;         // "stun:host:port", or empty for none
};

// Knowing the code isn't an account. So many may be signing in at once; one more
// takes the place of the one that has been at it longest, but gives everybody
// this long to type a password.
inline constexpr std::size_t          kMaxSigningIn    = 8;
inline constexpr std::chrono::seconds kTimeToSignIn{20};

// True for an address WebRtcHost would connect to.
bool valid_matchmaker_url(const std::string& url);

class WebRtcHost {
public:
    // `accounts_on` is asked from several threads.
    WebRtcHost(ControlServer& server, const core::InternetAccess& access,
               std::function<bool()> accounts_on, WebRtcHostConfig config);
    ~WebRtcHost();

    void start();
    void stop();

    // Call after access or accounts have changed. When it returns, no command
    // from a browser that is no longer welcome is carried out any more.
    void refresh();

    struct Status {
        // "off", "needs_accounts", "connecting", "ready" or "unreachable"
        std::string state;
        std::size_t connections = 0;   // browsers that are signed in
    };
    Status status() const;

private:
    struct Impl;
    std::unique_ptr<Impl> impl_;
};

} // namespace liveplay::net
