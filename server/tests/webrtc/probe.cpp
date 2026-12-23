// WebRTC feasibility probe (docs/WEBRTC_REMOTE_PLAN.md, phase 0).
//
//   liveplay-webrtc-probe selftest          two peers in this process, and TLS checks
//   liveplay-webrtc-probe wss <url> [ca]    does wss:// accept a genuine certificate?
//   liveplay-webrtc-probe serve             answer a browser; JSON lines on stdin/stdout
//
// `serve` reads {"type":"offer","sdp":…} and prints {"type":"answer","sdp":…}.
// The browser opens the three channels the plan describes:
//   live    reliable    every text message is echoed
//   rest    reliable    "get <n>" sends n bytes in 16 KiB chunks, then "end";
//                       binary messages are counted, "count" reports the total
//   meters  unreliable  "start <n>" sends n frames of about 4 KB at 30 Hz

#include <nlohmann/json.hpp>
#include <rtc/rtc.hpp>

#include <algorithm>
#include <atomic>
#include <chrono>
#include <condition_variable>
#include <filesystem>
#include <functional>
#include <iostream>
#include <memory>
#include <mutex>
#include <optional>
#include <string>
#include <thread>
#include <variant>
#include <vector>

using nlohmann::json;
using namespace std::chrono_literals;

namespace {

constexpr std::size_t kChunk     = 16 * 1024;
constexpr std::size_t kHighWater = 256 * 1024;

// One line at a time: callbacks arrive on libdatachannel's threads.
void say(const json& j) {
    static std::mutex m;
    std::lock_guard lock{m};
    std::cout << j.dump() << std::endl;
}

// A one-shot result that any thread may set.
template <typename T> class Waiter {
public:
    void set(T v) {
        {
            std::lock_guard lock{m_};
            if (value_) return;
            value_ = std::move(v);
        }
        cv_.notify_all();
    }
    std::optional<T> wait(std::chrono::milliseconds limit) {
        std::unique_lock lock{m_};
        cv_.wait_for(lock, limit, [&] { return value_.has_value(); });
        return value_;
    }

private:
    std::mutex              m_;
    std::condition_variable cv_;
    std::optional<T>        value_;
};

// Where this system keeps its CA bundle. vcpkg's static OpenSSL looks in the
// directory it was built in, which exists on no user's machine. "" on Windows:
// the patched libdatachannel uses the system certificate store there.
std::string system_ca_bundle() {
#ifndef _WIN32
    for (const char* p : {"/etc/ssl/certs/ca-certificates.crt",   // Debian, Ubuntu, Arch
                          "/etc/pki/tls/certs/ca-bundle.crt",     // Fedora, RHEL
                          "/etc/ssl/ca-bundle.pem",               // openSUSE
                          "/etc/ssl/cert.pem"})                   // macOS, Alpine
        if (std::error_code ec; std::filesystem::exists(p, ec)) return p;
#endif
    return {};
}

// "" once open, otherwise what went wrong.
std::string try_wss(const std::string& url, bool verify, const std::string& ca) {
    rtc::WebSocket::Configuration cfg;
    cfg.disableTlsVerification = !verify;
    cfg.connectionTimeout      = 10s;
    if (!ca.empty()) cfg.caCertificatePemFile = ca;
    auto done = std::make_shared<Waiter<std::string>>();
    rtc::WebSocket ws{cfg};
    ws.onOpen([done] { done->set(""); });
    ws.onError([done](std::string e) { done->set("error: " + e); });
    ws.onClosed([done] { done->set("closed before opening"); });
    try {
        ws.open(url);
    } catch (const std::exception& e) {
        return e.what();
    }
    const auto r = done->wait(15s);
    ws.resetCallbacks();
    ws.close();
    return r.value_or("timed out");
}

// ---------------------------------------------------------------------------
// The answering side
// ---------------------------------------------------------------------------

// Sends n bytes without letting the send buffer grow: the next chunks go out
// when it has drained, so a big answer can't hold up memory (or a GO).
//
// libdatachannel may call onBufferedAmountLow from INSIDE send(), on the same
// thread, so pump() must not hold a lock while it sends: a nested or parallel
// call only leaves a note that there is more to do.
struct BulkSend {
    std::weak_ptr<rtc::DataChannel> dc;
    std::size_t                     left = 0;
    std::size_t                     peak = 0;
    std::atomic<int>                calls{0};

    void pump() {
        if (calls.fetch_add(1) > 0) return;
        int seen = 1;
        do {
            seen = calls.load();
            step();
        } while (!calls.compare_exchange_strong(seen, 0));
    }

private:
    bool ended_ = false;

    void step() {
        auto c = dc.lock();
        if (!c || !c->isOpen() || ended_) return;
        while (left > 0 && c->bufferedAmount() < kHighWater) {
            const std::size_t n = std::min(left, kChunk);
            c->send(rtc::binary(n, std::byte{0x5a}));
            left -= n;
            peak = std::max(peak, c->bufferedAmount());
        }
        if (left == 0) {
            ended_ = true;
            c->send("end " + std::to_string(peak));
        }
    }
};

struct Peer {
    std::shared_ptr<rtc::PeerConnection>           pc;
    std::vector<std::shared_ptr<rtc::DataChannel>> channels;
    std::mutex                                     m;
    std::thread                                    meters;
    std::atomic<bool>                              stop{false};

    ~Peer() {
        stop = true;
        if (meters.joinable()) meters.join();
        if (pc) {
            pc->resetCallbacks();
            pc->close();
        }
    }

    void adopt(std::shared_ptr<rtc::DataChannel> dc) {
        const std::string label = dc->label();
        std::weak_ptr<rtc::DataChannel> weak = dc;
        if (label == "live") {
            dc->onMessage([weak](rtc::message_variant m) {
                if (auto c = weak.lock()) c->send(std::move(m));
            });
        } else if (label == "rest") {
            auto received = std::make_shared<std::atomic<std::size_t>>(0);
            dc->setBufferedAmountLowThreshold(kHighWater / 4);
            dc->onMessage(
                [received](rtc::binary b) { *received += b.size(); },
                [weak, received](std::string s) {
                    auto c = weak.lock();
                    if (!c) return;
                    if (s == "count") {
                        c->send(std::to_string(received->load()));
                    } else if (s.rfind("get ", 0) == 0) {
                        auto job  = std::make_shared<BulkSend>();
                        job->dc   = weak;
                        job->left = std::stoul(s.substr(4));
                        c->onBufferedAmountLow([job] { job->pump(); });
                        job->pump();
                    }
                });
        } else if (label == "meters") {
            dc->onMessage([this, weak](rtc::message_variant m) {
                const auto* s = std::get_if<std::string>(&m);
                if (!s || s->rfind("start ", 0) != 0 || meters.joinable()) return;
                const int n = std::stoi(s->substr(6));
                meters = std::thread{[this, weak, n] {
                    const std::string pad(4000, 'm');
                    auto next = std::chrono::steady_clock::now();
                    for (int i = 0; i < n && !stop; ++i) {
                        auto c = weak.lock();
                        if (!c || !c->isOpen()) return;
                        c->send(json{{"seq", i}, {"pad", pad}}.dump());
                        c.reset();
                        next += 33ms;
                        std::this_thread::sleep_until(next);
                    }
                }};
            });
        }
        std::lock_guard lock{m};
        channels.push_back(std::move(dc));
    }
};

rtc::Configuration rtc_config(const std::string& stun) {
    rtc::Configuration cfg;
    if (!stun.empty()) cfg.iceServers.emplace_back(stun);
    return cfg;
}

std::unique_ptr<Peer> answer(const std::string& offer, const std::string& stun,
                             std::function<void(std::string)> on_sdp) {
    auto peer = std::make_unique<Peer>();
    peer->pc  = std::make_shared<rtc::PeerConnection>(rtc_config(stun));
    std::weak_ptr<rtc::PeerConnection> weak = peer->pc;
    peer->pc->onDataChannel([p = peer.get()](auto dc) { p->adopt(std::move(dc)); });
    peer->pc->onStateChange([weak](rtc::PeerConnection::State s) {
        json j{{"type", "state"}, {"state", static_cast<int>(s)}};
        if (auto pc = weak.lock(); pc && s == rtc::PeerConnection::State::Connected) {
            j["connected"] = true;
            rtc::Candidate local, remote;
            if (pc->getSelectedCandidatePair(&local, &remote)) {
                j["local"]  = std::string(local);
                j["remote"] = std::string(remote);
            }
        }
        say(j);
    });
    peer->pc->onGatheringStateChange([weak, on_sdp](rtc::PeerConnection::GatheringState s) {
        if (s != rtc::PeerConnection::GatheringState::Complete) return;
        if (auto pc = weak.lock())
            if (auto d = pc->localDescription()) on_sdp(std::string(*d));
    });
    peer->pc->setRemoteDescription(rtc::Description(offer, "offer"));
    return peer;
}

int serve(const std::string& stun) {
    std::unique_ptr<Peer> peer;
    std::string line;
    while (std::getline(std::cin, line)) {
        try {
            const json j = json::parse(line);
            if (j.value("type", "") != "offer") continue;
            peer.reset();
            peer = answer(j.at("sdp"), stun, [](std::string sdp) {
                say({{"type", "answer"}, {"sdp", std::move(sdp)}});
            });
        } catch (const std::exception& e) {
            say({{"type", "error"}, {"message", e.what()}});
        }
    }
    return 0;
}

// ---------------------------------------------------------------------------
// Self-test
// ---------------------------------------------------------------------------
int g_failed = 0;

void check(bool ok, const std::string& what) {
    std::cout << (ok ? "  ok    " : "  FAIL  ") << what << std::endl;
    if (!ok) ++g_failed;
}

void test_data_channels() {
    auto a = std::make_shared<rtc::PeerConnection>(rtc_config(""));
    Waiter<std::string>      offer, echo, end, sdp, count;
    std::atomic<std::size_t> bytes{0};
    std::atomic<int>         frames{0};

    // Before the first channel: creating one starts gathering.
    a->onGatheringStateChange([&](rtc::PeerConnection::GatheringState s) {
        if (s == rtc::PeerConnection::GatheringState::Complete)
            offer.set(std::string(*a->localDescription()));
    });
    auto live = a->createDataChannel("live");
    auto rest = a->createDataChannel("rest");
    rtc::DataChannelInit loose;
    loose.reliability.unordered      = true;
    loose.reliability.maxRetransmits = 0;
    auto meters = a->createDataChannel("meters", loose);
    live->onOpen([&] { live->send("GO"); });
    live->onMessage([](rtc::binary) {}, [&](std::string s) { echo.set(std::move(s)); });
    rest->onOpen([&] {
        rest->send(rtc::binary(kChunk));
        rest->send("count");
    });
    rest->onMessage([&](rtc::binary b) { bytes += b.size(); },
                    [&](std::string s) {
                        if (s.rfind("end", 0) == 0) return end.set(std::move(s));
                        count.set(std::move(s));
                        rest->send("get 5000000");
                    });
    meters->onOpen([&] { meters->send("start 50"); });
    meters->onMessage([&](rtc::message_variant) { ++frames; });

    const auto o = offer.wait(10s);
    check(o.has_value(), "offer created");
    if (!o) return;
    auto b = answer(*o, "", [&](std::string s) { sdp.set(std::move(s)); });
    const auto ans = sdp.wait(10s);
    check(ans.has_value(), "answer created");
    if (ans) {
        check(ans->find("a=fingerprint:sha-256") != std::string::npos,
              "answer carries the DTLS fingerprint");
        a->setRemoteDescription(rtc::Description(*ans, "answer"));
        check(echo.wait(10s) == "GO", "live: message echoed");
        check(count.wait(10s) == std::to_string(kChunk), "rest: a 16 KiB message arrives whole");
        const auto e = end.wait(20s);
        check(e.has_value() && bytes == 5'000'000, "rest: 5 MB in chunks");
        if (e) {
            const auto peak = std::stoul(e->substr(4));
            check(peak <= kHighWater + kChunk, "rest: send buffer stays bounded (" +
                                                   std::to_string(peak / 1024) + " KiB)");
        }
        for (int i = 0; i < 80 && frames < 40; ++i) std::this_thread::sleep_for(50ms);
        check(frames >= 40, "meters: frames arrive (" + std::to_string(frames.load()) + " of 50)");
    }
    for (auto& c : {live, rest, meters}) c->resetCallbacks();
    a->resetCallbacks();
    a->close();
}

void test_dtls_fingerprint() {
    // What makes sealing the setup messages worth it: a peer whose certificate
    // doesn't match the fingerprint in the answer is refused.
    auto a = std::make_shared<rtc::PeerConnection>(rtc_config(""));
    Waiter<std::string> offer, sdp;
    Waiter<bool>        opened;
    a->onGatheringStateChange([&](rtc::PeerConnection::GatheringState s) {
        if (s == rtc::PeerConnection::GatheringState::Complete)
            offer.set(std::string(*a->localDescription()));
    });
    auto live = a->createDataChannel("live");
    live->onOpen([&] { opened.set(true); });
    a->onStateChange([&](rtc::PeerConnection::State s) {
        if (s == rtc::PeerConnection::State::Failed) opened.set(false);
    });
    const auto o = offer.wait(10s);
    if (!o) return check(false, "fingerprint: offer created");
    auto b   = answer(*o, "", [&](std::string s) { sdp.set(std::move(s)); });
    auto ans = sdp.wait(10s);
    if (!ans) return check(false, "fingerprint: answer created");
    const auto at = ans->find("sha-256 ") + 8;
    (*ans)[at]    = (*ans)[at] == '0' ? '1' : '0';
    a->setRemoteDescription(rtc::Description(*ans, "answer"));
    check(opened.wait(10s) == false, "a wrong DTLS fingerprint is refused");
    live->resetCallbacks();
    a->resetCallbacks();
    a->close();
}

void test_tls_verification() {
    // A server with a certificate nobody vouches for. It must be refused, and
    // must be reachable with the check off, or the refusal proves nothing.
    rtc::WebSocketServer::Configuration cfg;
    cfg.port        = 0;
    cfg.enableTls   = true;
    cfg.bindAddress = "127.0.0.1";
    rtc::WebSocketServer server{cfg};
    std::mutex m;
    std::vector<std::shared_ptr<rtc::WebSocket>> clients;
    server.onClient([&](std::shared_ptr<rtc::WebSocket> ws) {
        std::lock_guard lock{m};
        clients.push_back(std::move(ws));
    });
    const auto url = "wss://127.0.0.1:" + std::to_string(server.port());
    const auto off = try_wss(url, false, "");
    check(off.empty(), "wss: test server reachable with the check off" +
                           (off.empty() ? "" : " (" + off + ")"));
    const auto on = try_wss(url, true, system_ca_bundle());
    check(!on.empty(), "wss: a self-signed certificate is refused");
    server.stop();
}

int selftest() {
    test_data_channels();
    test_dtls_fingerprint();
    test_tls_verification();
    std::cout << (g_failed ? "FAILED" : "all passed") << std::endl;
    return g_failed ? 1 : 0;
}

} // namespace

int main(int argc, char** argv) {
    // Errors on stderr; stdout carries the JSON lines.
    rtc::InitLogger(rtc::LogLevel::Warning, [](rtc::LogLevel, std::string s) {
        std::cerr << "[rtc] " << s << std::endl;
    });
    const std::string mode = argc > 1 ? argv[1] : "";
    int code = 2;
    if (mode == "selftest") {
        code = selftest();
    } else if (mode == "serve") {
        code = serve(argc > 2 ? argv[2] : "");
    } else if (mode == "wss" && argc > 2) {
        const std::string ca = argc > 3 ? argv[3] : system_ca_bundle();
        const auto        r  = try_wss(argv[2], true, ca);
        std::cout << (r.empty() ? "open" : r) << " (CA: " << (ca.empty() ? "system store" : ca)
                  << ")" << std::endl;
        code = r.empty() ? 0 : 1;
    } else {
        std::cerr << "usage: liveplay-webrtc-probe selftest | wss <url> [ca.pem] | serve [stun]\n";
    }
    rtc::Cleanup().wait_for(5s);
    return code;
}
