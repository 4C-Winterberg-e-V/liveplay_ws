// Remote access over the internet, from the join code to a running show: a
// whole server, a stand-in for the matchmaker and a client that does what a
// browser will do, over real WebRTC connections on this machine.
//
// With a real browser and the real matchmaker: tests/e2e/webrtc-e2e.mjs.
#include "liveplay/audio/engine.hpp"
#include "liveplay/core/join_code.hpp"
#include "liveplay/core/output_map.hpp"
#include "liveplay/core/peer_protocol.hpp"
#include "liveplay/core/project_state.hpp"
#include "liveplay/core/secrets.hpp"
#include "liveplay/core/server_config.hpp"
#include "liveplay/core/user_prefs.hpp"
#include "liveplay/core/user_store.hpp"
#include "liveplay/net/control_server.hpp"
#include "liveplay/net/webrtc_host.hpp"

#include <httplib.h>
#include <nlohmann/json.hpp>
#include <sodium.h>
#include <rtc/rtc.hpp>

#include <atomic>
#include <chrono>
#include <condition_variable>
#include <cstdio>
#include <cstdlib>
#include <ctime>
#include <filesystem>
#include <fstream>
#include <map>
#include <mutex>
#include <optional>
#include <random>
#include <string>
#include <thread>
#include <tuple>
#include <vector>

using namespace liveplay;
using nlohmann::json;
using net::ControlServer;
using Clock = std::chrono::steady_clock;
using namespace std::chrono_literals;

static int failures = 0;
static void check(const std::string& name, bool ok, const std::string& detail = "") {
    std::printf("%s  %s%s%s\n", ok ? "PASS" : "FAIL", name.c_str(),
                ok || detail.empty() ? "" : "   got ", ok ? "" : detail.c_str());
    std::fflush(stdout);
    if (!ok) ++failures;
}
template <typename F>
static bool wait_for(F&& done, std::chrono::milliseconds limit = 10s) {
    const auto until = Clock::now() + limit;
    while (Clock::now() < until) {
        if (done()) return true;
        std::this_thread::sleep_for(5ms);
    }
    return done();
}
static rtc::binary to_binary(const std::string& s) {
    const auto* p = reinterpret_cast<const std::byte*>(s.data());
    return {p, p + s.size()};
}

// What matchmaker/ does, as far as the server can tell.
class Matchmaker {
public:
    Matchmaker() {
        rtc::WebSocketServer::Configuration c;
        c.port        = 0;
        c.bindAddress = "127.0.0.1";
        server_ = std::make_unique<rtc::WebSocketServer>(c);
        server_->onClient([this](std::shared_ptr<rtc::WebSocket> ws) {
            const std::weak_ptr<rtc::WebSocket> weak = ws;
            ws->onMessage([](rtc::binary) {}, [this, weak](std::string text) {
                const auto w = weak.lock();
                if (!w) return;
                if (text == "ping") { w->send(std::string{"pong"}); return; }
                const auto j = json::parse(text);
                std::lock_guard lock{mutex_};
                if (j["type"] == "host") {
                    host_  = w;
                    path_  = w->path().value_or("");
                    token_ = j["token"];
                    ++hosts_;
                    w->send(std::string{R"({"type":"ready"})"});
                } else if (j["type"] == "answer") {
                    answers_[j["guest"]] = j["box"];
                }
            });
            std::lock_guard lock{mutex_};
            sockets_.push_back(std::move(ws));
        });
    }
    ~Matchmaker() {
        server_->stop();
        for (auto& s : sockets_) { s->resetCallbacks(); s->close(); }
    }
    std::string url() const { return "ws://127.0.0.1:" + std::to_string(server_->port()); }
    std::string path()  { std::lock_guard l{mutex_}; return path_; }
    std::string token() { std::lock_guard l{mutex_}; return token_; }
    int         hosts() { std::lock_guard l{mutex_}; return hosts_; }
    void drop() {
        std::shared_ptr<rtc::WebSocket> h;
        { std::lock_guard l{mutex_}; h = host_; }
        if (h) h->close();
    }
    std::optional<std::string> pass_on(const std::string& guest, const std::string& session,
                                       const std::string& box, std::chrono::milliseconds limit) {
        {
            std::lock_guard l{mutex_};
            if (!host_ || !host_->isOpen()) return std::nullopt;
            host_->send(json{{"type", "offer"}, {"guest", guest}, {"session", session},
                             {"box", box}}.dump());
        }
        std::optional<std::string> answer;
        wait_for([&] {
            std::lock_guard l{mutex_};
            if (const auto it = answers_.find(guest); it != answers_.end()) answer = it->second;
            return answer.has_value();
        }, limit);
        return answer;
    }

private:
    std::unique_ptr<rtc::WebSocketServer>        server_;
    std::mutex                                   mutex_;
    std::vector<std::shared_ptr<rtc::WebSocket>> sockets_;
    std::shared_ptr<rtc::WebSocket>              host_;
    std::string                                  path_, token_;
    std::map<std::string, std::string>           answers_;
    int                                          hosts_ = 0;
};

// What the join page will do.
class Browser {
public:
    struct Answer { int status = 0; std::string type, body; json j() const { return json::parse(body, nullptr, false); } };

    ~Browser() { leave(); }
    void leave() {
        if (!pc_) return;
        pc_->resetCallbacks();
        for (auto& c : {live_, rest_, meters_}) if (c) c->resetCallbacks();
        pc_->close();
        pc_.reset();
    }

    // "connected", or what came instead.
    std::string join(Matchmaker& mm, const std::string& code, std::chrono::milliseconds limit = 10s) {
        const auto secret = core::JoinSecret::derive(code);
        if (!secret) return "not a code";
        pc_ = std::make_shared<rtc::PeerConnection>();
        std::atomic<bool> gathered{false};
        pc_->onGatheringStateChange([&](rtc::PeerConnection::GatheringState s) {
            if (s == rtc::PeerConnection::GatheringState::Complete) gathered = true;
        });
        live_ = pc_->createDataChannel("live");
        rest_ = pc_->createDataChannel("rest");
        rtc::DataChannelInit loose;
        loose.reliability.unordered      = true;
        loose.reliability.maxRetransmits = 0;
        meters_ = pc_->createDataChannel("meters", loose);
        live_->onMessage([this](rtc::binary b) { on_live(b); }, [](std::string) {});
        rest_->onMessage([this](rtc::binary b) { on_rest(b); }, [](std::string) {});
        meters_->onMessage([this](rtc::binary b) {
            ++meters;
            b.resize(core::kPeerFrameHeader);   // "got it": the same id, nothing in it
            if (confirms) meters_->send(b);
        }, [](std::string) {});
        live_->onClosed([this] { closed = true; });
        if (!wait_for([&] { return gathered.load(); })) return "no offer";
        const std::string guest = core::random_name(), session = core::random_name();
        const auto box = secret->seal(core::JoinSecret::Kind::Offer, session,
            json{{"type", "offer"}, {"sdp", std::string(*pc_->localDescription())}}.dump());
        pc_->onGatheringStateChange(nullptr);
        const auto sealed = mm.pass_on(guest, session, box, limit);
        if (!sealed) return "no answer";
        const auto plain = secret->open(core::JoinSecret::Kind::Answer, session, *sealed);
        if (!plain) return "an answer that doesn't open";
        const auto j = json::parse(*plain);
        if (j["type"] != "answer") return j["type"];
        pc_->setRemoteDescription(rtc::Description(j["sdp"].get<std::string>(), "answer"));
        return wait_for([&] { return live_->isOpen() && rest_->isOpen() && meters_->isOpen(); })
                   ? "connected" : "no connection";
    }

    // The server's clock, as far as it is known here.
    std::int64_t now() {
        std::lock_guard l{mutex_};
        return clock_ + std::chrono::duration_cast<std::chrono::milliseconds>(Clock::now() - clock_at_).count();
    }
    bool has_clock() { std::lock_guard l{mutex_}; return clock_ != 0; }

    std::uint32_t ask(const std::string& method, const std::string& url, const std::string& body = "",
                      std::optional<std::int64_t> at = std::nullopt) {
        const auto id = next_++;
        json rest{{"token", token}, {"url", url}};
        if (at) rest["at"] = *at;
        const std::string message = R"({"method":")" + method + R"(",)" + rest.dump().substr(1) + "\n" + body;
        send(rest_, id, message);
        return id;
    }
    Answer wait(std::uint32_t id) {
        Answer a;
        wait_for([&] {
            std::lock_guard l{mutex_};
            const auto it = answers_.find(id);
            if (it == answers_.end()) return false;
            a = it->second;
            return true;
        });
        return a;
    }
    Answer call(const std::string& method, const std::string& url, const std::string& body = "") {
        return wait(ask(method, url, body, now()));
    }
    Answer login(const std::string& name, const std::string& password) {
        const auto a = call("POST", "/api/auth/login", json{{"name", name}, {"password", password}}.dump());
        if (a.status == 200) token = a.j().value("token", "");
        return a;
    }
    void say(const json& j) { say_text(j.dump()); }
    void say_text(const std::string& text) { send(live_, next_++, text); }
    bool heard(const std::string& part) {
        std::lock_guard l{mutex_};
        for (const auto& t : said_) if (t.find(part) != std::string::npos) return true;
        return false;
    }
    bool open_live() {
        say({{"type", "rtc_open"}, {"token", token}});
        return wait_for([&] { return heard("rtc_opened"); });
    }
    void raw(const std::string& frame, bool text = false) {
        if (text) live_->send(frame);
        else      live_->send(to_binary(frame));
    }

    std::string       token;
    std::atomic<int>  meters{0};
    std::atomic<bool> confirms{true};
    std::atomic<bool> closed{false};

private:
    static void send(const std::shared_ptr<rtc::DataChannel>& dc, std::uint32_t id, const std::string& m) {
        std::size_t at = 0;
        do {
            const auto n = std::min(core::kPeerFramePayload, m.size() - at);
            dc->send(to_binary(core::make_peer_frame(id, at + n < m.size(), m.substr(at, n))));
            at += n;
        } while (at < m.size());
    }
    void on_live(const rtc::binary& b) {
        auto m = live_in_.push({reinterpret_cast<const char*>(b.data()), b.size()});
        if (!m) return;
        std::lock_guard l{mutex_};
        const auto j = json::parse(m->data, nullptr, false);
        if (j.value("type", "") == "rtc_clock") {
            clock_    = j["now"];
            clock_at_ = Clock::now();
        } else {
            said_.push_back(std::move(m->data));
        }
    }
    void on_rest(const rtc::binary& b) {
        auto m = rest_in_.push({reinterpret_cast<const char*>(b.data()), b.size()});
        if (!m) return;
        const auto line = m->data.find('\n');
        const auto head = json::parse(m->data.substr(0, line));
        std::lock_guard l{mutex_};
        answers_[m->id] = {head["status"], head["type"], m->data.substr(line + 1)};
    }

    std::shared_ptr<rtc::PeerConnection> pc_;
    std::shared_ptr<rtc::DataChannel>    live_, rest_, meters_;
    core::PeerFrameReader                live_in_, rest_in_;
    std::atomic<std::uint32_t>           next_{1};
    std::mutex                           mutex_;
    std::vector<std::string>             said_;
    std::map<std::uint32_t, Answer>      answers_;
    std::int64_t                         clock_ = 0;
    Clock::time_point                    clock_at_{};
};

static void run(const std::filesystem::path& dir) {
    namespace fs = std::filesystem;
    core::secrets::set_key_path(dir / "secret.key");
    // Not started: nothing here needs sound, and a CI machine has none.
    audio::AudioEngine engine{audio::EngineConfig{}};
    core::OutputMap    outputs;  outputs.set_path(dir / "outputs.json");
    core::UserStore    users;    users.set_path(dir / "users.json"); users.load();
    core::UserPrefs    prefs;    prefs.set_dir(dir / "prefs");
    core::ServerConfig config;   config.set_path(dir / "liveplay.json");
    core::ProjectState state{engine, outputs};
    Matchmaker mm;

    net::ControlServerConfig cfg;
    cfg.bind_address         = "127.0.0.1";
    cfg.port                 = static_cast<std::uint16_t>(20000 + std::random_device{}() % 20000);
    cfg.internet_access_file = (dir / "internet-access.json").string();
    cfg.matchmaker_url       = mm.url();   // and no STUN: nothing leaves this machine
    cfg.join_page_url        = "https://join.example/";
    ControlServer server{engine, state, outputs, users, prefs, config, cfg};
    server.start();

    // The desk, over HTTP.
    httplib::Client desk{"127.0.0.1", cfg.port};
    check("the server comes up", wait_for([&] { return bool(desk.Get("/api/health")); }));
    const auto patch = [&](const json& body) {
        const auto r = desk.Patch("/api/internet", body.dump(), "application/json");
        return r ? r->status : 0;
    };
    const auto status = [&] {
        const auto r = desk.Get("/api/internet/status");
        return r ? json::parse(r->body, nullptr, false) : json{};
    };
    const auto state_is = [&](const char* want) {
        return wait_for([&] { return status().value("state", "") == want; });
    };
    const auto sign_desk_in = [&](const char* name, const char* password) {
        const auto r = desk.Post("/api/auth/login", json{{"name", name}, {"password", password}}.dump(),
                                 "application/json");
        desk.set_bearer_token_auth(json::parse(r->body).value("token", ""));
    };

    std::puts("-- turning it on");
    check("off at first", status()["enabled"] == false && status()["state"] == "off");
    check("needs accounts", patch({{"enabled", true}}) == 409);
    check("the matchmaker knows nothing of us", mm.hosts() == 0);
    users.add_user("boss", "password1", core::UserRole::Admin);
    users.add_user("op", "password2", core::UserRole::Operator);
    check("not for strangers", desk.Get("/api/internet/status")->status == 401);
    sign_desk_in("op", "password2");
    check("an operator can't turn it on", patch({{"enabled", true}}) == 403);
    sign_desk_in("boss", "password1");
    check("bad values", patch({{"enabled", "yes"}}) == 400 && patch({{"newCode", 1}}) == 400);
    check("no new code while off", patch({{"newCode", true}}) == 409);
    check("an administrator can", patch({{"enabled", true}}) == 200);
    check("ready", state_is("ready"), status().dump());
    const std::string code = status()["code"].is_string() ? status()["code"].get<std::string>() : "";
    check("there is a code", core::normalize_join_code(code).has_value());
    check("the matchmaker gets the room and not the code",
          mm.path() == "/v1/rooms/" + core::JoinSecret::derive(code)->room() + "/host" &&
          mm.token().size() == 43);
    sign_desk_in("op", "password2");
    check("an operator sees the code", status()["code"] == code);
    sign_desk_in("boss", "password1");
    check("the settings say where to enter it", status()["joinPage"] == "https://join.example/");

    std::puts("-- joining");
    {
        Browser b;
        check("with another code: no answer", b.join(mm, "0000-0000-0000", 1500ms) == "no answer");
    }
    Browser b;
    const auto joined = b.join(mm, code);
    check("with the code", joined == "connected", joined);
    if (joined != "connected") return;
    check("told the time", wait_for([&] { return b.has_clock(); }));
    check("not signed in: no show", b.call("GET", "/api/project").status == 401);
    b.say({{"type", "stop_all"}});
    check("not signed in: no commands", wait_for([&] { return b.heard(R"("status":401)"); }));
    check("a wrong password", b.login("op", "nope").status == 401);
    check("signs in", b.login("op", "password2").status == 200 && !b.token.empty());
    {
        // Shorter than on the show's own network, and the token itself says so.
        const auto life = [](const std::string& body) {
            const json r = json::parse(body);
            const auto t = r["token"].get<std::string>();
            const auto from = t.find('.') + 1;
            auto part = t.substr(from, t.rfind('.') - from);
            std::vector<unsigned char> raw(part.size());
            std::size_t n = 0;
            if (sodium_base642bin(raw.data(), raw.size(), part.data(), part.size(), nullptr, &n, nullptr,
                                  sodium_base64_VARIANT_URLSAFE_NO_PADDING) != 0) return std::pair{0LL, 0LL};
            const auto until = json::parse(raw.begin(), raw.begin() + static_cast<std::ptrdiff_t>(n))["x"].get<long long>();
            return std::pair{r["expiresIn"].get<long long>(), until - static_cast<long long>(std::time(nullptr))};
        };
        const auto body = json{{"name", "op"}, {"password", "password2"}}.dump();
        const auto away  = life(b.call("POST", "/api/auth/login", body).body);
        const auto at_desk = life(desk.Post("/api/auth/login", body, "application/json")->body);
        check("signed in for hours", away.first == 18 * 3600 && std::abs(away.second - away.first) < 60,
              std::to_string(away.first) + " " + std::to_string(away.second));
        check("and for a month at the desk", at_desk.first == 30 * 86400 && std::abs(at_desk.second - at_desk.first) < 60);
    }
    check("goes live", b.open_live());
    check("counted", status()["connections"] == 1);
    check("sees the show", b.call("GET", "/api/project").status == 200);
    check("gets the state", wait_for([&] { return b.heard("playback_snapshot"); }));
    {
        // Against what the server sends in that time: a slow machine sends less.
        std::atomic<int> sent{0};
        const auto s = server.open_peer_socket("probe", b.token,
            {[](std::string) {}, [](const std::string&) {}, [&](const std::string&) { ++sent; }});
        b.meters = 0;
        std::this_thread::sleep_for(2s);
        const int got = b.meters, want = sent;
        server.peer_socket_closed(s.socket, "done");
        check("levels, ten a second at most, and most of them arrive",
              got > 0 && got <= 25 && got * 10 >= want * 7,
              std::to_string(got) + " of " + std::to_string(want));
    }
    {
        b.confirms = false;
        std::this_thread::sleep_for(1500ms);   // those it still sends at first
        b.meters = 0;
        std::this_thread::sleep_for(2500ms);
        const int got = b.meters;
        check("levels nobody confirms don't pile up", got >= 1 && got <= 4, std::to_string(got));
        b.confirms = true;
        b.meters   = 0;
        check("and come back", wait_for([&] { return b.meters > 10; }));
    }
    check("and not among the commands", !b.heard(R"("type":"meters")"));
    b.say({{"type", "set_show_mode"}, {"enabled", true}});
    check("a command works, and the change comes back",
          wait_for([&] { return b.heard("show_mode_changed") && state.show_mode(); }));
    check("files stay closed", b.call("GET", "/api/fs/list").status == 403);
    {
        // The stored picture of a cue, by the item's uuid. The media itself is
        // silent, so these levels can only come from the file.
        const fs::path show = dir / "show";
        fs::create_directories(show / "waveforms");
        fs::create_directories(show / "media");
        {
            constexpr std::uint32_t kBytes = 48000 * 2;   // a second, mono, 16 bit
            std::string wav = "RIFF";
            const auto put = [&](std::uint32_t v, int bytes) { for (; bytes--; v >>= 8) wav += static_cast<char>(v & 0xff); };
            put(36 + kBytes, 4); wav += "WAVEfmt "; put(16, 4); put(1, 2); put(1, 2);
            put(48000, 4); put(96000, 4); put(2, 2); put(16, 2); wav += "data"; put(kBytes, 4);
            wav.append(kBytes, '\0');
            std::ofstream(show / "media" / "a.wav", std::ios::binary) << wav;
        }
        std::ofstream(show / "waveforms" / "cue-1.json")
            << json{{"bucket_count", 4}, {"channels", json::array({json{{"peak", {0.1, 0.2, 0.3, 0.4}}}})}};
        std::ofstream(show / "show.liveplay") << json{{"name", "Show"}, {"folderPath", (show).string()},
            {"items", json::array({json{{"uuid", "cue-1"}, {"index", {0}}, {"type", "audio"},
                {"displayName", "One"}, {"mediaPath", "media/a.wav"}, {"duration", 1.0}}})}};
        const auto loaded = desk.Post("/api/project/load",
            json{{"path", (show / "show.liveplay").string()}}.dump(), "application/json");
        check("a show is open", loaded && loaded->status == 200, loaded ? loaded->body : "");
        const auto w = b.call("GET", "/api/waveform/cue-1?buckets=4");
        check("a cue's waveform by its uuid", w.status == 200 && w.body.find("0.4") != std::string::npos,
              std::to_string(w.status) + " " + w.body);
        check("nobody's waveform", b.call("GET", "/api/waveform/cue-2?buckets=4").status == 404);
    }
    check("the code can't be seen from out there", b.call("GET", "/api/internet/status").status == 403);

    std::puts("-- no late GO");
    // 404 or 409 is GO's own answer: nothing is armed. It was carried out.
    const auto go = b.call("POST", "/api/transport/go").status;
    check("in time", go != 408 && go != 400 && go != 403, std::to_string(go));
    check("too late", b.wait(b.ask("POST", "/api/transport/go", "", b.now() - 2500)).status == 408);
    check("without a time", b.wait(b.ask("POST", "/api/transport/go")).status == 400);
    check("Stop always works", b.wait(b.ask("POST", "/api/transport/stop_all", "", b.now() - 60000)).status == 200);
    b.say({{"type", "go"}, {"at", b.now() - 2500}});
    check("too late, on the live channel", wait_for([&] { return b.heard(R"("late":true)"); }));

    std::puts("-- what doesn't belong");
    {
        Browser x, y;
        check("connected", x.join(mm, code) == "connected" && y.join(mm, code) == "connected");
        x.raw("\7\0\0\0\0", false);
        check("a broken frame ends the connection", wait_for([&] { return x.closed.load(); }));
        y.raw("text", true);
        check("so does text", wait_for([&] { return y.closed.load(); }));
        check("nobody else's", !b.closed && b.call("GET", "/api/health").status == 200);
    }

    std::puts("-- commands don't wait for the levels");
    {
        const auto t0 = Clock::now();
        for (int i = 0; i < 100; ++i) b.say({{"type", "set_locale"}, {"locale", "x" + std::to_string(i)}});
        check("a hundred are done", wait_for([&] { return b.heard("\"x99\""); }));
        const auto took = std::chrono::duration_cast<std::chrono::milliseconds>(Clock::now() - t0).count();
        check("in less than a tick each", took < 1500, std::to_string(took) + " ms");
    }

    std::puts("-- nonsense from somebody signed in");
    {
        // Everything a browser may say, with each value replaced by ones nobody
        // expects. Always the same, so a failure can be repeated.
        const json odd = {nullptr, true, -1, 0, 1e308, -1e308, 9223372036854775807LL, 18446744073709551615ULL, "",
            "cue-1", "../../etc/passwd", std::string(3000, 'x'), std::string("\0\x7f", 2), json::array(),
            json::object(), json::array({json::array({nullptr, 1, "a"})}), json{{"type", json::object()}}};
        const auto mutate = [&](const json& good, const auto& use) {
            for (const auto& [key, _] : good.items()) {
                for (const auto& v : odd) { json bad = good; bad[key] = v; use(bad); }
                json without = good;
                without.erase(key);
                use(without);
            }
        };
        const std::vector<json> says = {
            {{"type", "play"}, {"cue_id", "c"}, {"item_uuid", "cue-1"}, {"at", 0}},
            {{"type", "stop"}, {"cue_id", "c"}, {"item_uuid", "cue-1"}, {"fade_ms", 10}},
            {{"type", "pause"}, {"cue_id", "c"}, {"item_uuid", "cue-1"}},
            {{"type", "resume"}, {"cue_id", "c"}, {"item_uuid", "cue-1"}, {"at", 0}},
            {{"type", "stop_all"}, {"fade_ms", 0}}, {{"type", "stop_current"}}, {{"type", "go"}, {"at", 0}},
            {{"type", "gain"}, {"cue_id", "c"}, {"item_uuid", "cue-1"}, {"db", -3}, {"gain", 1}},
            {{"type", "fade"}, {"cue_id", "c"}, {"item_uuid", "cue-1"}, {"in_ms", 5}, {"out_ms", 5}},
            {{"type", "seek"}, {"cue_id", "c"}, {"item_uuid", "cue-1"}, {"seconds", 0.5}, {"position", 0.5}},
            {{"type", "set_next_item"}, {"item_uuid", "cue-1"}, {"uuid", "cue-1"}},
            {{"type", "set_selection"}, {"uuids", {"cue-1"}}, {"item_uuid", "cue-1"}, {"anchor", "cue-1"}},
            {{"type", "select_step"}, {"direction", 1}, {"delta", 1}, {"tab", "default"}},
            {{"type", "set_show_mode"}, {"enabled", true}}, {{"type", "set_locale"}, {"locale", "en"}},
            {{"type", "set_analyser"}, {"busId", "master"}}, {{"type", "set_meter_hz"}, {"hz", 10}},
            {{"type", "set_view"}, {"playlistTab", "default"}, {"cartPage", "default"}},
            {{"type", "bus_gain"}, {"busId", "master"}, {"gainDb", 0}, {"final", true}},
            {{"type", "bus_mute"}, {"busId", "master"}, {"mute", false}},
            {{"type", "bus_pfl"}, {"busId", "master"}, {"pfl", false}, {"enabled", false}}, {{"type", "ping"}}};
        int said = 0;
        // Carried out in order with the rest, so an answer means all before it is done.
        const auto caught_up = [&] {
            return b.call("POST", "/api/ui/showmode", R"({"enabled":true})").status == 200;
        };
        std::string stuck_at;
        for (const auto& good : says) {
            mutate(good, [&](json bad) {
                if (good.contains("at") && bad.contains("at") && bad["at"] == 0) bad["at"] = b.now();
                b.say(bad);
                ++said;
            });
            if (stuck_at.empty() && !caught_up()) stuck_at = good.dump();
        }
        check("every command is taken", stuck_at.empty(), stuck_at);
        for (const auto& text : {std::string{"null"}, std::string{"[]"}, std::string{"{"}, std::string(100000, '['),
                                 std::string{"\xff\xfe"}, std::string{R"({"type":"ping","type":"go"})"}})
            b.say_text(text);
        check("and every text", caught_up());
        const std::vector<std::tuple<const char*, const char*, json>> asks = {
            {"PATCH", "/api/project/items/cue-1", {{"displayName", "One"}, {"volume", 1}, {"color", "#fff"}, {"index", {0}},
                {"inPoint", 0}, {"outPoint", 1}, {"duration", 1}, {"fadeInDuration", 0}, {"startBehavior", {{"action", "nothing"}}},
                {"endBehavior", {{"action", "nothing"}}}, {"duckingBehavior", {{"mode", "stop-all"}}}, {"uuid", "cue-1"}, {"type", "audio"}}},
            {"POST", "/api/project/items/reorder", {{"uuid", "cue-1"}, {"uuids", {"cue-1"}}, {"parentUuid", nullptr}, {"index", 0}, {"position", 0}}},
            {"POST", "/api/project/cart", {{"slot", 0}, {"itemUuid", "cue-1"}, {"page", "default"}}},
            {"POST", "/api/project/save", {{"extra", 1}}},
            {"POST", "/api/selection", {{"uuids", {"cue-1"}}, {"anchor", "cue-1"}}},
            {"POST", "/api/project/items/cue-1/seek", {{"seconds", 0}, {"position", 0}}},
            {"PATCH", "/api/buses/master", {{"name", "M"}, {"gainDb", 0}, {"muted", false}, {"sends", json::array()}, {"dsp", json::object()}}},
            {"POST", "/api/buses/master/dsp", {{"eq", json::object()}, {"comp", json::object()}, {"enabled", true}}},
            {"POST", "/api/buses/master/pan", {{"pan", 0}}},
            {"POST", "/api/preview", {{"itemUuid", "cue-1"}, {"item_uuid", "cue-1"}, {"position", 0}}},
            {"PATCH", "/api/prefs", {{"theme", {{"mode", "dark"}}}, {"locale", "en"}, {"ui", json::object()}}},
            {"POST", "/api/ui/showmode", {{"enabled", true}}}};
        std::string bad_answer;
        for (const auto& [method, url, good] : asks) {
            std::vector<std::pair<std::uint32_t, std::string>> waiting;   // all at once: quicker
            mutate(good, [&, method = method, url = url](const json& bad) {
                waiting.emplace_back(b.ask(method, url, bad.dump(), b.now()), bad.dump().substr(0, 200));
                ++said;
            });
            for (const auto& [id, body] : waiting) {
                const auto a = b.wait(id);
                if ((a.status < 200 || a.status >= 500) && bad_answer.empty())
                    bad_answer = std::string{method} + " " + url + " " + std::to_string(a.status) + " " + body +
                                 " -> " + a.body.substr(0, 200);
            }
        }
        for (const char* url : {"/api/waveform/..%2f..%2fusers.json", "/api/waveform/%00", "/api/waveform/cue-1?buckets=-1",
                                "/api/waveform/cue-1?buckets=4294967295", "/api/waveform/cue-1?buckets=99999999999999999999",
                                "/api/project/items?offset=-5&limit=-5", "/api/project/items?offset=99999999999&limit=99999999999",
                                "/api//project", "/api/project/../users", "/api/cues/%ff", "//", "", "?", "/api/buses/%2e%2e"}) {
            const auto a = b.call("GET", url);
            ++said;
            if ((a.status < 200 || a.status >= 500) && bad_answer.empty())
                bad_answer = std::string{"GET "} + url + " " + std::to_string(a.status) + " " + a.body.substr(0, 200);
        }
        check("every question has an answer", bad_answer.empty(), bad_answer);
        check("and it still works, after " + std::to_string(said),
              !b.closed && b.call("GET", "/api/health").status == 200 && b.call("GET", "/api/project").status == 200);
        const auto stored = desk.Get("/api/project");
        check("the show can still be read", stored && stored->status == 200 && json::accept(stored->body));
        for (const char* url : {"/api/project/items", "/api/state/summary", "/api/media/missing", "/api/buses", "/api/cues"}) {
            const auto r = desk.Get(url);
            check(std::string{"and "} + url, r && r->status == 200, r ? r->body.substr(0, 200) : "");
        }
        check("and played", b.call("POST", "/api/project/items/cue-1/play").status == 200);
    }

    std::puts("-- how many");
    {
        std::vector<std::unique_ptr<Browser>> many;
        std::string last;
        wait_for([&] { return status()["connections"] == 1; });
        std::this_thread::sleep_for(500ms);   // the two above are gone for good
        for (int i = 0; i < 9; ++i) {
            many.push_back(std::make_unique<Browser>());
            last = many.back()->join(mm, code);
            if (last != "connected") break;
        }
        check("eight may be signing in, the ninth is told", many.size() == 9 && last == "busy",
              std::to_string(many.size()) + " " + last);
        // Nobody can hold every place: whoever has been at it longest makes room.
        std::this_thread::sleep_for(net::kTimeToSignIn + 500ms);
        Browser late;
        check("later on one makes room", late.join(mm, code) == "connected");
        int gone = 0;
        check("only one", wait_for([&] {
            gone = 0;
            for (const auto& x : many) gone += x->closed;
            return gone > 0;
        }) && gone == 1);
        for (int i = 0; i < 60 && !late.closed; ++i) late.ask("GET", "/api/project");
        check("who keeps asking without an account is hung up on", wait_for([&] { return late.closed.load(); }));
        many.clear();
        check("free again afterwards", wait_for([&] {
            Browser x;
            return x.join(mm, code) == "connected";
        }, 15s));
    }

    std::puts("-- the matchmaker goes away");
    const int before = mm.hosts();
    mm.drop();
    check("who is connected stays", b.call("GET", "/api/health").status == 200);
    check("we go back to it", wait_for([&] { return mm.hosts() > before; }) && state_is("ready"));

    std::puts("-- a new code");
    const auto t0 = Clock::now();
    check("made", patch({{"newCode", true}}) == 200);
    b.say({{"type", "set_show_mode"}, {"enabled", false}});
    check("ends every connection", wait_for([&] { return b.closed.load(); }));
    const auto took = std::chrono::duration_cast<std::chrono::milliseconds>(Clock::now() - t0).count();
    check("at once", took < 2000, std::to_string(took) + " ms");
    check("with a word", b.heard("rtc_closed"));
    check("and nothing more is carried out", state.show_mode());
    check("ready", state_is("ready"));
    const std::string second = status()["code"];
    check("it is another one", second != code);
    {
        Browser x;
        check("the old one is worth nothing", x.join(mm, code, 1500ms) == "no answer");
        Browser y;
        check("the new one works", y.join(mm, second) == "connected");
        y.login("op", "password2");
        check("live", y.open_live());
        users.set_auth_required(false);
        check("accounts off ends it", wait_for([&] { return y.closed.load(); }));
        check("and closes the room", state_is("needs_accounts") && status()["code"].is_null());
        users.set_auth_required(true);
        check("accounts on: back", state_is("ready") && status()["code"] == second);
    }
    {
        Browser x;
        check("connected", x.join(mm, second) == "connected");
        x.login("op", "password2");
        check("live", x.open_live());
        check("signed out everywhere", x.call("POST", "/api/auth/logout_all").status == 200);
        check("ends it", wait_for([&] { return x.closed.load(); }));
    }
    {
        Browser x;
        check("connected", x.join(mm, second) == "connected");
        check("off", patch({{"enabled", false}}) == 200);
        check("ends it, signed in or not", wait_for([&] { return x.closed.load(); }));
        check("off is off", status()["state"] == "off" && status()["code"].is_null());
    }

    std::puts("-- stopping");
    check("on again", patch({{"enabled", true}}) == 200 && state_is("ready"));
    Browser last;
    check("connected", last.join(mm, status()["code"]) == "connected");
    last.login("op", "password2");
    check("live", last.open_live());
    const auto t1 = Clock::now();
    server.stop();
    check("doesn't take long", Clock::now() - t1 < 5s);
    check("the browser is told", wait_for([&] { return last.closed.load(); }) && last.heard("rtc_closed"));
}

int main() {
    namespace fs = std::filesystem;
    check("wss is fine", net::valid_matchmaker_url("wss://m.example"));
    for (const char* bad : {"", "wss://", "ws://m.example", "https://m.example", "ws://127.0.0.1.evil.example",
                            "ws://localhost@evil.example"})
        check(std::string{"not a matchmaker: "} + bad, !net::valid_matchmaker_url(bad));

    const fs::path dir = fs::temp_directory_path() /
        ("lp-webrtc-host-" + std::to_string(std::random_device{}()));
    fs::create_directories(dir);
    run(dir);
    rtc::Cleanup().wait_for(5s);
    std::error_code ec;
    fs::remove_all(dir, ec);
    std::printf("\n%s (%d failure%s)\n", failures ? "FAILED" : "OK", failures, failures == 1 ? "" : "s");
    return failures ? 1 : 0;
}
