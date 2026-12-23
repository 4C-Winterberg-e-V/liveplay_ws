#include "liveplay/net/webrtc_host.hpp"

#include "liveplay/core/internet_access.hpp"
#include "liveplay/core/join_code.hpp"
#include "liveplay/core/peer_protocol.hpp"
#include "liveplay/logger.hpp"
#include "liveplay/net/control_server.hpp"

#include <nlohmann/json.hpp>
#include <rtc/rtc.hpp>

#include <algorithm>
#include <atomic>
#include <chrono>
#include <condition_variable>
#include <deque>
#include <filesystem>
#include <map>
#include <mutex>
#include <optional>
#include <random>
#include <thread>
#include <utility>
#include <vector>

namespace liveplay::net {

using nlohmann::json;
using namespace std::chrono_literals;
using Clock = std::chrono::steady_clock;

namespace {

constexpr std::size_t kMaxSignedIn  = 16;
// What somebody who hasn't signed in may get wrong before we hang up.
constexpr int kMistakes = 50;
constexpr auto kConnectWithin = 30s;
constexpr auto kSignInWithin  = 2min;
constexpr auto kGatherWithin  = 3s;           // then answer with the addresses found
constexpr auto kLastWords     = 250ms;        // for rtc_closed to get out

// What may wait for a slow connection. `rest` is kept short, because what is
// already in the send buffer goes out before the next message on `live`.
constexpr std::size_t kRestBuffered   = 64 * 1024;
constexpr std::size_t kSctpBuffer     = 64 * 1024;
constexpr std::size_t kLiveBuffered   = 4 * 1024 * 1024;
// Levels on their way that the browser hasn't confirmed. When none of them gets
// there, or no confirmation comes back, another is tried after a while.
constexpr std::uint32_t kMetersOnTheWay = 6;
constexpr std::int64_t  kMetersRetryMs  = 1000;
constexpr std::size_t kAnswersWaiting = 4 * 1024 * 1024;
// What may wait to be carried out, per thread of a connection.
// After a dropout everything arrives at once, a fader being moved included.
constexpr std::size_t kLaneMessages = 1024;
constexpr std::size_t kLaneBytes    = 4 * 1024 * 1024;

constexpr auto kPingEvery = 25s;

std::int64_t now_ms() {
    return std::chrono::duration_cast<std::chrono::milliseconds>(
               Clock::now().time_since_epoch()).count();
}

rtc::binary to_binary(const std::string& s) {
    const auto* p = reinterpret_cast<const std::byte*>(s.data());
    return {p, p + s.size()};
}

// Where this system keeps its CA bundle. vcpkg's static OpenSSL looks in the
// directory it was built in, which exists on no user's machine. Nothing on
// Windows: the patched libdatachannel uses the system's certificate store.
std::optional<std::string> system_ca_bundle() {
#ifndef _WIN32
    for (const char* p : {"/etc/ssl/certs/ca-certificates.crt",   // Debian, Ubuntu, Arch
                          "/etc/pki/tls/certs/ca-bundle.crt",     // Fedora, RHEL
                          "/etc/ssl/ca-bundle.pem",               // openSUSE
                          "/etc/ssl/cert.pem"})                   // macOS, Alpine
        if (std::error_code ec; std::filesystem::exists(p, ec)) return p;
#endif
    return std::nullopt;
}

void init_rtc() {
    static std::once_flag once;
    std::call_once(once, [] {
        rtc::InitLogger(rtc::LogLevel::Warning, [](rtc::LogLevel level, std::string text) {
            if (level <= rtc::LogLevel::Error) Logger::warn("[WebRTC] {}", text);
            else                               Logger::debug("[WebRTC] {}", text);
        });
        rtc::SctpSettings sctp;
        sctp.sendBufferSize = kSctpBuffer;
        rtc::SetSctpSettings(sctp);
    });
}

// Data channels and nothing else: no audio, no video.
bool only_data(const std::string& sdp) {
    std::size_t media = 0;
    for (std::size_t at = sdp.find("m="); at != std::string::npos; at = sdp.find("m=", at + 1)) {
        if (at != 0 && sdp[at - 1] != '\n') continue;
        if (++media > 1 || sdp.compare(at, 14, "m=application ") != 0) return false;
    }
    return media == 1;
}

// Messages waiting for one of a connection's threads.
class Lane {
public:
    // False when too much is waiting.
    bool push(core::PeerMessage m, bool live) {
        std::lock_guard lock{mutex_};
        if (queue_.size() >= kLaneMessages || bytes_ + m.data.size() > kLaneBytes) return false;
        bytes_ += m.data.size();
        queue_.push_back({std::move(m), live});
        cv_.notify_one();
        return true;
    }
    void close() {
        std::lock_guard lock{mutex_};
        closed_ = true;
        cv_.notify_all();
    }
    std::optional<std::pair<core::PeerMessage, bool>> next() {
        std::unique_lock lock{mutex_};
        cv_.wait(lock, [&] { return closed_ || !queue_.empty(); });
        if (closed_) return std::nullopt;
        auto m = std::move(queue_.front());
        queue_.pop_front();
        bytes_ -= m.first.data.size();
        return m;
    }

private:
    std::mutex                                    mutex_;
    std::condition_variable                       cv_;
    std::deque<std::pair<core::PeerMessage, bool>> queue_;
    std::size_t                                   bytes_  = 0;
    bool                                          closed_ = false;
};

// Answers on their way out on `rest`, a frame of each in turn, without letting
// the send buffer grow.
//
// libdatachannel may call onBufferedAmountLow from inside send(), on the same
// thread, so nothing is locked while sending: a nested or parallel pump() only
// leaves a note that there is more to do.
class AnswerQueue {
public:
    void attach(std::shared_ptr<rtc::DataChannel> dc) {
        {
            std::lock_guard lock{mutex_};
            channel_ = std::move(dc);
        }
        pump();
    }
    // False when the browser isn't taking its answers.
    bool add(std::uint32_t id, std::string data) {
        {
            std::lock_guard lock{mutex_};
            if (waiting_ > 4 * kAnswersWaiting) return false;
            waiting_ += data.size();
            queue_.push_back({id, std::move(data), 0});
        }
        pump();
        return true;
    }
    // Until there is room for more. False once closed.
    bool wait_for_room() {
        std::unique_lock lock{mutex_};
        room_.wait(lock, [&] { return closed_ || waiting_ < kAnswersWaiting; });
        return !closed_;
    }
    void close() {
        std::lock_guard lock{mutex_};
        closed_ = true;
        room_.notify_all();
    }
    void pump() {
        if (calls_.fetch_add(1) > 0) return;
        int seen = 1;
        do {
            seen = calls_.load();
            while (send_one()) {}
        } while (!calls_.compare_exchange_strong(seen, 0));
    }

private:
    struct Answer {
        std::uint32_t id;
        std::string   data;
        std::size_t   sent;
    };

    bool send_one() {
        std::shared_ptr<rtc::DataChannel> dc;
        std::string frame;
        {
            std::lock_guard lock{mutex_};
            if (closed_ || queue_.empty() || !channel_ || !channel_->isOpen() ||
                channel_->bufferedAmount() >= kRestBuffered)
                return false;
            dc = channel_;
            Answer a = std::move(queue_.front());
            queue_.pop_front();
            const auto n = std::min(core::kPeerFramePayload, a.data.size() - a.sent);
            const bool more = a.sent + n < a.data.size();
            frame = core::make_peer_frame(a.id, more, std::string_view{a.data}.substr(a.sent, n));
            a.sent += n;
            if (more) {
                queue_.push_back(std::move(a));
            } else {
                waiting_ -= a.data.size();
                room_.notify_all();
            }
        }
        try {
            dc->send(to_binary(frame));
            return true;
        } catch (const std::exception&) {
            return false;   // closed meanwhile
        }
    }

    std::mutex                        mutex_;
    std::condition_variable           room_;
    std::shared_ptr<rtc::DataChannel> channel_;
    std::deque<Answer>                queue_;
    std::size_t                       waiting_ = 0;
    bool                              closed_  = false;
    std::atomic<int>                  calls_{0};
};

// One browser.
struct Peer {
    std::string       id;        // names it in the log and the client list
    std::string       guest;     // the matchmaker's name for this attempt
    std::string       session;   // the browser's
    Clock::time_point created = Clock::now();

    std::shared_ptr<rtc::PeerConnection> pc;
    AnswerQueue                          answers;
    Lane                                 commands;
    Lane                                 reads;
    std::thread                          command_thread;
    std::thread                          read_thread;

    // Set once, by whoever wants it gone; from then on nothing it sends is
    // carried out and nothing is sent to it.
    std::atomic<bool> closing{false};
    std::atomic<bool> connected{false};
    std::atomic<bool> signed_in{false};
    std::atomic<int>  mistakes{0};
    std::atomic<int>  threads_running{0};

    // The worker's own.
    bool                             answered = false;
    std::optional<Clock::time_point> hang_up_at;

    std::shared_ptr<rtc::DataChannel> channel(const char* label) {
        std::lock_guard lock{mutex_};
        const auto it = channels_.find(label);
        return it == channels_.end() ? nullptr : it->second;
    }
    // False for a second one of the same name.
    bool adopt(const std::string& label, std::shared_ptr<rtc::DataChannel> dc) {
        std::lock_guard lock{mutex_};
        return channels_.emplace(label, std::move(dc)).second;
    }
    std::map<std::string, std::shared_ptr<rtc::DataChannel>, std::less<>> channels() {
        std::lock_guard lock{mutex_};
        return channels_;
    }

    // False when the connection can't keep up.
    bool send_live(const std::string& text) {
        const auto dc = channel("live");
        if (!dc || !dc->isOpen()) return true;
        if (dc->bufferedAmount() > kLiveBuffered) return false;
        // Each message has an id of its own, so messages from two threads can
        // mix without a lock.
        const std::uint32_t mid = next_live_.fetch_add(1);
        try {
            std::size_t at = 0;
            do {
                const auto n = std::min(core::kPeerFramePayload, text.size() - at);
                const bool more = at + n < text.size();
                dc->send(to_binary(core::make_peer_frame(mid, more,
                                                         std::string_view{text}.substr(at, n))));
                at += n;
            } while (at < text.size());
        } catch (const std::exception&) { /* closed meanwhile */ }
        return true;
    }
    // Only the newest levels are worth anything: what can't go now is dropped.
    void send_meters(const std::string& text) {
        const auto dc = channel("meters");
        if (!dc || !dc->isOpen() || text.size() > core::kPeerFramePayload || dc->bufferedAmount() > 0)
            return;
        std::uint32_t mid = 0;
        {
            std::lock_guard lock{mutex_};
            const auto now = now_ms();
            if (meters_sent_ - meters_seen_ >= kMetersOnTheWay && now - meters_at_ < kMetersRetryMs) return;
            meters_at_ = now;
            mid = ++meters_sent_;
        }
        try { dc->send(to_binary(core::make_peer_frame(mid, false, text))); }
        catch (const std::exception&) { /* closed meanwhile */ }
    }
    // The browser has got this one, and nothing older is on its way any more.
    void meters_arrived(std::uint32_t mid) {
        std::lock_guard lock{mutex_};
        if (mid > meters_seen_ && mid <= meters_sent_) meters_seen_ = mid;
    }

private:
    std::mutex mutex_;
    std::map<std::string, std::shared_ptr<rtc::DataChannel>, std::less<>> channels_;
    std::atomic<std::uint32_t> next_live_{0};
    std::uint32_t meters_sent_ = 0, meters_seen_ = 0;
    std::int64_t  meters_at_   = 0;
};
using PeerPtr = std::shared_ptr<Peer>;

} // namespace

bool valid_matchmaker_url(const std::string& url) {
    if (url.starts_with("wss://")) return url.size() > 6;
    for (const char* local : {"ws://127.0.0.1", "ws://localhost", "ws://[::1]"}) {
        const std::string prefix{local};
        if (url.starts_with(prefix) &&
            (url.size() == prefix.size() || url[prefix.size()] == ':' || url[prefix.size()] == '/'))
            return true;
    }
    return false;
}

struct WebRtcHost::Impl {
    ControlServer&              server;
    const core::InternetAccess& access;
    std::function<bool()>       accounts_on;
    WebRtcHostConfig            cfg;

    // Lock order: `mutex` is the innermost of the server's locks. Nothing is
    // called with it held but `access` and `accounts_on`.
    mutable std::mutex                mutex;
    std::condition_variable           cv;
    std::deque<std::function<void()>> tasks;
    bool                              running = false;
    std::vector<PeerPtr>              peers;
    std::string                       code;             // in force, empty while off
    std::uint64_t                     generation = 0;   // counts changes of `code`
    std::string                       state = "off";
    std::thread                       worker;

    // The worker's own.
    std::uint64_t                   seen_generation = 0;
    std::optional<core::JoinSecret> secret;
    std::string                     host_token;
    std::shared_ptr<rtc::WebSocket> link;
    std::uint64_t                   link_id    = 0;
    bool                            link_ready = false;
    bool                            pong_due   = false;
    Clock::time_point               ping_at{};
    Clock::time_point               retry_at{};
    int                             failures = 0;
    Clock::time_point               clock_at{};
    std::minstd_rand                jitter{std::random_device{}()};

    Impl(ControlServer& s, const core::InternetAccess& a, std::function<bool()> on,
         WebRtcHostConfig c)
        : server(s), access(a), accounts_on(std::move(on)), cfg(std::move(c)) {
        while (cfg.matchmaker.ends_with('/')) cfg.matchmaker.pop_back();
    }

    void post(std::function<void()> task) {
        std::lock_guard lock{mutex};
        if (!running || tasks.size() >= 1000) return;
        tasks.push_back(std::move(task));
        cv.notify_one();
    }

    void set_state(std::string s) {
        std::lock_guard lock{mutex};
        if (!code.empty()) state = std::move(s);
    }

    // -----------------------------------------------------------------------
    // Whether browsers are welcome at all
    // -----------------------------------------------------------------------
    void refresh() {
        std::lock_guard lock{mutex};
        if (!running) return;
        const auto  now_on = access.access();
        const bool  ok     = now_on && accounts_on();
        std::string wanted = ok ? now_on->code : std::string{};
        if (!ok) state = now_on ? "needs_accounts" : "off";
        if (wanted == code) return;
        code = std::move(wanted);
        ++generation;
        if (!code.empty()) state = "connecting";
        for (const auto& p : peers) p->closing = true;
        cv.notify_one();
    }

    // -----------------------------------------------------------------------
    // The worker
    // -----------------------------------------------------------------------
    void run() {
        for (;;) {
            std::deque<std::function<void()>> todo;
            {
                std::unique_lock lock{mutex};
                // Hanging up is on a timer; everything else can take a second.
                const auto patience = peers.empty() ? 1000ms : 100ms;
                cv.wait_for(lock, patience, [&] {
                    return !running || !tasks.empty() || generation != seen_generation;
                });
                if (!running) break;
                todo.swap(tasks);
            }
            refresh();   // accounts can also go off in ways nobody tells us about
            follow_code();
            for (const auto& task : todo) guarded(task);
            guarded([this] { tend_link(); });
            guarded([this] { tend_peers(); });
        }
        drop_link();
        hang_up_all();
    }

    template <typename F> void guarded(F&& f) {
        try { f(); }
        catch (const std::exception& e) { Logger::warn("Internet access: {}", e.what()); }
    }

    // On, off or a new code: start over with the matchmaker.
    void follow_code() {
        std::string current;
        {
            std::lock_guard lock{mutex};
            if (generation == seen_generation) return;
            seen_generation = generation;
            current = code;
        }
        drop_link();
        secret.reset();
        failures = 0;
        retry_at = {};
        if (current.empty()) return;
        const auto a = access.access();
        if (!a || a->code != current) return;   // changed again; refresh() will say
        host_token = a->host_token;
        init_rtc();
        secret = core::JoinSecret::derive(current);
        if (!secret) Logger::error("Internet access: could not work out the keys for the join code");
    }

    // -----------------------------------------------------------------------
    // The matchmaker
    // -----------------------------------------------------------------------
    void drop_link() {
        ++link_id;
        link_ready = false;
        if (!link) return;
        link->resetCallbacks();
        try { link->close(); } catch (const std::exception&) {}
        link.reset();
    }

    void tend_link() {
        if (!secret) return;
        const auto now = Clock::now();
        if (!link) {
            if (now >= retry_at) connect();
            return;
        }
        if (now < ping_at) return;
        if (!link_ready || pong_due) return lost("no answer");
        pong_due = true;
        ping_at  = now + kPingEvery;
        link->send(std::string{"ping"});
    }

    void connect() {
        rtc::WebSocket::Configuration c;
        c.connectionTimeout    = 10s;
        c.maxMessageSize       = 64 * 1024;
        c.caCertificatePemFile = system_ca_bundle();
        link       = std::make_shared<rtc::WebSocket>(c);
        link_ready = false;
        pong_due   = false;
        ping_at    = Clock::now() + 15s;   // by then it has to be ready
        const auto mine = ++link_id;
        const auto when_current = [this, mine](auto f) {
            return [this, mine, f = std::move(f)](auto... args) {
                post([this, mine, f, args...] { if (mine == link_id) f(args...); });
            };
        };
        link->onOpen(when_current([this] {
            link->send(json{{"type", "host"}, {"token", host_token}}.dump());
        }));
        link->onClosed(when_current([this] {
            lost(link_ready ? "the connection ended" : "it hung up");
        }));
        link->onError(when_current([this](std::string why) { lost(why); }));
        link->onMessage([](rtc::binary) {}, when_current([this](std::string text) { heard(text); }));
        try {
            link->open(cfg.matchmaker + "/v1/rooms/" + secret->room() + "/host");
        } catch (const std::exception& e) {
            lost(e.what());
        }
    }

    void lost(const std::string& why) {
        const bool was_ready = link_ready;
        drop_link();
        // Connections that stand don't need it, so they stay.
        failures = was_ready ? 0 : std::min(failures + 1, 6);
        const int most = 1000 << failures;   // 1 s up to about a minute
        retry_at = Clock::now() + std::chrono::milliseconds{
            most / 2 + static_cast<int>(jitter() % static_cast<unsigned>(most / 2 + 1))};
        set_state(was_ready ? "connecting" : "unreachable");
        if (was_ready || failures == 1)
            Logger::warn("Internet access: lost the matchmaker ({}); trying again", why);
    }

    void heard(const std::string& text) {
        if (text == "pong") { pong_due = false; return; }
        const auto j = json::parse(text, nullptr, false);
        if (!j.is_object()) return;
        const auto field = [&](const char* k) {
            const auto it = j.find(k);
            return it != j.end() && it->is_string() ? it->get<std::string>() : std::string{};
        };
        const auto type = field("type");
        if (type == "ready") {
            link_ready = true;
            failures   = 0;
            ping_at    = Clock::now() + kPingEvery;
            set_state("ready");
            Logger::info("Internet access: ready; browsers can join with the code");
        } else if (type == "offer") {
            on_offer(field("guest"), field("session"), field("box"));
        }
    }

    // -----------------------------------------------------------------------
    // Browsers
    // -----------------------------------------------------------------------
    void reply(const std::string& guest, const std::string& session, const json& message) {
        if (!link_ready || !secret) return;
        link->send(json{{"type", "answer"}, {"guest", guest},
                        {"box", secret->seal(core::JoinSecret::Kind::Answer, session,
                                             message.dump())}}.dump());
    }

    void on_offer(const std::string& guest, const std::string& session, const std::string& box) {
        if (!secret) return;
        // Whoever doesn't know the code gets no answer.
        const auto plain = secret->open(core::JoinSecret::Kind::Offer, session, box);
        if (!plain) return;
        const auto j = json::parse(*plain, nullptr, false);
        if (!j.is_object() || !j.contains("sdp") || !j["sdp"].is_string()) return;
        const auto sdp = j["sdp"].get<std::string>();
        if (!only_data(sdp)) return;

        std::size_t signed_in = 0, signing_in = 0;
        {
            std::lock_guard lock{mutex};
            PeerPtr oldest;
            for (const auto& p : peers) {
                if (p->closing) continue;
                ++(p->signed_in ? signed_in : signing_in);
                if (!p->signed_in && (!oldest || p->created < oldest->created)) oldest = p;
            }
            // Or somebody with nothing but the code could take every place.
            if (signing_in >= kMaxSigningIn && Clock::now() - oldest->created > kTimeToSignIn) {
                end(oldest);
                --signing_in;
            }
        }
        if (signed_in >= kMaxSignedIn || signing_in >= kMaxSigningIn) {
            Logger::warn("Internet access: turned a browser away, too many are connected");
            return reply(guest, session, {{"type", "busy"}});
        }

        auto peer     = std::make_shared<Peer>();
        peer->id      = core::random_name();
        peer->guest   = guest;
        peer->session = session;

        rtc::Configuration c;
        if (!cfg.stun.empty()) c.iceServers.emplace_back(cfg.stun);
        c.maxMessageSize = 64 * 1024;
        peer->pc = std::make_shared<rtc::PeerConnection>(c);
        const std::weak_ptr<Peer> weak = peer;
        peer->pc->onDataChannel([this, weak](std::shared_ptr<rtc::DataChannel> dc) {
            if (const auto p = weak.lock()) on_channel(p, std::move(dc));
        });
        peer->pc->onStateChange([weak](rtc::PeerConnection::State s) {
            const auto p = weak.lock();
            if (!p) return;
            if (s == rtc::PeerConnection::State::Connected) p->connected = true;
            if (s == rtc::PeerConnection::State::Failed || s == rtc::PeerConnection::State::Closed)
                end(p);
        });
        peer->pc->onGatheringStateChange([this, weak](rtc::PeerConnection::GatheringState s) {
            if (s == rtc::PeerConnection::GatheringState::Complete)
                post([this, weak] { if (const auto p = weak.lock()) answer(p); });
        });

        {
            std::lock_guard lock{mutex};
            if (generation != seen_generation) return;   // the code is no longer good
            peers.push_back(peer);
        }
        peer->threads_running = 2;
        peer->command_thread = std::thread{[this, peer] { run_commands(peer); }};
        peer->read_thread    = std::thread{[this, peer] { run_reads(peer); }};
        try {
            peer->pc->setRemoteDescription(rtc::Description(sdp, "offer"));
        } catch (const std::exception& e) {
            Logger::warn("Internet access: a browser sent an offer that can't be used: {}", e.what());
            end(peer);
        }
    }

    void answer(const PeerPtr& peer) {
        if (peer->answered || peer->closing) return;
        const auto d = peer->pc->localDescription();
        if (!d) return;
        peer->answered = true;
        reply(peer->guest, peer->session, {{"type", "answer"}, {"sdp", std::string(*d)}});
    }

    // From any thread: this connection is over. The worker looks at every
    // connection ten times a second and does the rest.
    static void end(const PeerPtr& peer) { peer->closing = true; }

    // On one of libdatachannel's threads.
    void on_channel(const PeerPtr& peer, std::shared_ptr<rtc::DataChannel> dc) {
        const std::string label = dc->label();
        if ((label != "live" && label != "rest" && label != "meters") || !peer->adopt(label, dc))
            return end(peer);
        const std::weak_ptr<Peer> weak = peer;
        dc->onClosed([weak] { if (const auto p = weak.lock()) end(p); });
        if (label == "rest") {
            dc->setBufferedAmountLowThreshold(kRestBuffered / 2);
            dc->onBufferedAmountLow([weak] { if (const auto p = weak.lock()) p->answers.pump(); });
            peer->answers.attach(dc);
        }
        auto reader = std::make_shared<core::PeerFrameReader>();
        dc->onMessage(
            [weak, reader, live = label == "live", meters = label == "meters"](rtc::binary b) {
                const auto p = weak.lock();
                if (!p || p->closing) return;
                auto m = reader->push({reinterpret_cast<const char*>(b.data()), b.size()});
                if (reader->broken()) return end(p);
                if (!m) return;
                if (meters) return p->meters_arrived(m->id);
                const bool read = !live && m->data.starts_with(R"({"method":"GET")");
                if (!(read ? p->reads : p->commands).push(std::move(*m), live)) end(p);
            },
            [weak](std::string) { if (const auto p = weak.lock()) end(p); });
    }

    // -----------------------------------------------------------------------
    // A connection's two threads
    // -----------------------------------------------------------------------
    void run_reads(const PeerPtr& peer) {
        while (auto m = peer->reads.next()) {
            if (peer->closing || !peer->answers.wait_for_room()) break;
            on_request(peer, m->first);
        }
        --peer->threads_running;
    }

    void run_commands(const PeerPtr& peer) {
        std::uint64_t socket = 0;
        while (auto m = peer->commands.next()) {
            if (peer->closing) break;
            if (m->second) on_live(peer, m->first.data, socket);
            else           on_request(peer, m->first);
        }
        if (socket) server.peer_socket_closed(socket, "the connection ended");
        --peer->threads_running;
    }

    // Is it too late for a command given at `head["at"]`? Nullopt: it doesn't say.
    static std::optional<bool> too_late(const json& head) {
        const auto it = head.find("at");
        if (it == head.end() || !it->is_number()) return std::nullopt;
        return static_cast<double>(now_ms()) - it->get<double>() >
               static_cast<double>(core::kPeerCommandMaxAgeMs);
    }

    void on_request(const PeerPtr& peer, const core::PeerMessage& m) {
        const auto respond = [&](int status, const std::string& type, const std::string& body) {
            if (status >= 400 && !peer->signed_in && ++peer->mistakes > kMistakes) return end(peer);
            if (!peer->answers.add(m.id, json{{"status", status}, {"type", type}}.dump() + "\n" + body))
                end(peer);
        };
        const auto refuse = [&](int status, const char* why) {
            respond(status, "application/json", json{{"error", why}}.dump());
        };
        const auto line = m.data.find('\n');
        const auto head = json::parse(m.data.substr(0, line), nullptr, false);
        ControlServer::PeerRequest r;
        const auto text = [&](const char* k, std::string& out) {
            const auto it = head.find(k);
            if (it == head.end()) return true;
            if (!it->is_string()) return false;
            out = it->get<std::string>();
            return true;
        };
        if (line == std::string::npos || !head.is_object() || !text("method", r.method) ||
            !text("url", r.url) || !text("token", r.token))
            return refuse(400, "not a request");
        r.body = m.data.substr(line + 1);
        if (core::peer_request_expires(r.method, r.url.substr(0, r.url.find('?')))) {
            const auto late = too_late(head);
            if (!late) return refuse(400, "this command has to say when it was given");
            if (*late) {
                Logger::warn("Internet access: {} from webrtc:{} came too late and was not carried out",
                             r.url, peer->id);
                return refuse(408, "the command came too late and was not carried out");
            }
        }
        const auto a = server.handle_peer_request(peer->id, r);
        respond(a.status, a.content_type, a.body);
    }

    void on_live(const PeerPtr& peer, const std::string& text, std::uint64_t& socket) {
        const auto say = [&](const json& j) { peer->send_live(j.dump()); };
        const auto j = json::parse(text, nullptr, false);
        std::string type;
        if (j.is_object())
            if (const auto it = j.find("type"); it != j.end() && it->is_string())
                type = it->get<std::string>();
        if (type == "rtc_open") {
            if (socket) return end(peer);
            const auto it = j.find("token");
            const std::weak_ptr<Peer> weak = peer;
            const auto opened = server.open_peer_socket(
                peer->id, it != j.end() && it->is_string() ? it->get<std::string>() : std::string{},
                // Called with the server's locks held: hand over and return.
                {[weak](std::string t) {
                     const auto p = weak.lock();
                     if (p && !p->closing && !p->send_live(t)) end(p);
                 },
                 [weak](const std::string&) { if (const auto p = weak.lock()) end(p); },
                 [weak](const std::string& t) {
                     const auto p = weak.lock();
                     if (p && !p->closing) p->send_meters(t);
                 }});
            if (opened.status != 200)
                return say({{"type", "rtc_refused"}, {"status", opened.status}});
            socket          = opened.socket;
            peer->signed_in = true;
            return say({{"type", "rtc_opened"}});
        }
        if (!socket) return say({{"type", "rtc_refused"}, {"status", 401}});
        if (core::peer_message_expires(type)) {
            const auto late = too_late(j);
            if (!late || *late) {
                Logger::warn("Internet access: '{}' from webrtc:{} came too late and was not carried out",
                             type, peer->id);
                return say({{"type", "error"}, {"late", true}, {"command", type},
                            {"message", "the command came too late and was not carried out"}});
            }
        }
        server.peer_socket_message(socket, text);
    }

    // -----------------------------------------------------------------------
    // Time passing
    // -----------------------------------------------------------------------
    void tend_peers() {
        const auto now = Clock::now();
        const bool tick = now >= clock_at;
        if (tick) clock_at = now + 1s;
        std::vector<PeerPtr> all;
        {
            std::lock_guard lock{mutex};
            all = peers;
        }
        for (const auto& p : all) {
            const auto age = now - p->created;
            if (!p->closing) {
                if (!p->answered && age > kGatherWithin) answer(p);
                if ((!p->connected && age > kConnectWithin) || (!p->signed_in && age > kSignInWithin))
                    p->closing = true;
                else if (tick && p->connected &&
                         !p->send_live(json{{"type", "rtc_clock"}, {"now", now_ms()}}.dump()))
                    p->closing = true;
            }
            if (p->closing && !p->hang_up_at) {
                say_goodbye(p);
                p->hang_up_at = now + kLastWords;
            }
            if (p->hang_up_at && now >= *p->hang_up_at) hang_up(p);
        }
        // Threads can still be in the middle of a request. Take them when they
        // are done, so one slow request doesn't hold up everybody else.
        std::vector<PeerPtr> done;
        {
            std::lock_guard lock{mutex};
            const auto gone = std::stable_partition(peers.begin(), peers.end(), [](const PeerPtr& p) {
                return p->pc || p->threads_running > 0;
            });
            done.assign(gone, peers.end());
            peers.erase(gone, peers.end());
        }
        for (const auto& p : done) join(p);
    }

    void say_goodbye(const PeerPtr& p) {
        p->commands.close();
        p->reads.close();
        p->answers.close();
        p->send_live(json{{"type", "rtc_closed"}, {"reason", "access ended"}}.dump());
    }

    void hang_up(const PeerPtr& p) {
        if (!p->pc) return;
        p->pc->resetCallbacks();   // first: it could still bring a channel
        for (const auto& [_, dc] : p->channels()) dc->resetCallbacks();
        try { p->pc->close(); } catch (const std::exception&) {}
        p->pc.reset();
    }

    static void join(const PeerPtr& p) {
        if (p->command_thread.joinable()) p->command_thread.join();
        if (p->read_thread.joinable())    p->read_thread.join();
    }

    void hang_up_all() {
        std::vector<PeerPtr> all;
        {
            std::lock_guard lock{mutex};
            all.swap(peers);
        }
        if (all.empty()) return;
        for (const auto& p : all) {
            p->closing = true;
            if (!p->hang_up_at) say_goodbye(p);
        }
        std::this_thread::sleep_for(kLastWords);
        for (const auto& p : all) hang_up(p);
        for (const auto& p : all) join(p);
    }
};

WebRtcHost::WebRtcHost(ControlServer& server, const core::InternetAccess& access,
                       std::function<bool()> accounts_on, WebRtcHostConfig config)
    : impl_(std::make_unique<Impl>(server, access, std::move(accounts_on), std::move(config))) {}

WebRtcHost::~WebRtcHost() { stop(); }

void WebRtcHost::start() {
    if (!valid_matchmaker_url(impl_->cfg.matchmaker)) return;
    {
        std::lock_guard lock{impl_->mutex};
        if (impl_->running) return;
        impl_->running = true;
    }
    impl_->worker = std::thread{[this] { impl_->run(); }};
    refresh();
}

void WebRtcHost::stop() {
    {
        std::lock_guard lock{impl_->mutex};
        if (!impl_->running) return;
        impl_->running = false;
        for (const auto& p : impl_->peers) p->closing = true;
        impl_->cv.notify_all();
    }
    impl_->worker.join();
}

void WebRtcHost::refresh() { impl_->refresh(); }

WebRtcHost::Status WebRtcHost::status() const {
    std::lock_guard lock{impl_->mutex};
    Status s{impl_->state, 0};
    for (const auto& p : impl_->peers)
        if (p->signed_in && !p->closing) ++s.connections;
    return s;
}

} // namespace liveplay::net
