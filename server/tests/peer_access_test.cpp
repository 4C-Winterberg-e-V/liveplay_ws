// Browsers on the internet (WebRTC) against a whole running server: every
// restriction on the address "webrtc:<id>", over the one way in that
// ControlServer offers them. What is on the list is peer_policy_test.cpp's.
#include "liveplay/audio/engine.hpp"
#include "liveplay/core/output_map.hpp"
#include "liveplay/core/project_state.hpp"
#include "liveplay/core/secrets.hpp"
#include "liveplay/core/server_config.hpp"
#include "liveplay/core/user_prefs.hpp"
#include "liveplay/core/user_store.hpp"
#include "liveplay/net/control_server.hpp"

#include <atomic>
#include <chrono>
#include <cstdio>
#include <filesystem>
#include <mutex>
#include <nlohmann/json.hpp>
#include <random>
#include <string>
#include <thread>
#include <vector>

using namespace liveplay;
using nlohmann::json;
using net::ControlServer;

static int failures = 0;
static void check(const std::string& name, bool ok, const std::string& detail = "") {
    std::printf("%s  %s%s%s\n", ok ? "PASS" : "FAIL", name.c_str(),
                ok || detail.empty() ? "" : "   got ", ok ? "" : detail.c_str());
    if (!ok) ++failures;
}

template <typename F>
static bool wait_for(F&& done) {
    for (int i = 0; i < 300; ++i) {
        if (done()) return true;
        std::this_thread::sleep_for(std::chrono::milliseconds(10));
    }
    return done();
}

// The far end of a live connection.
struct Inbox {
    std::mutex               mutex;
    std::vector<std::string> texts;
    std::vector<std::string> closes;

    ControlServer::PeerSocket io() {
        return {[this](std::string t) { std::lock_guard l{mutex}; texts.push_back(std::move(t)); },
                [this](const std::string& r) { std::lock_guard l{mutex}; closes.push_back(r); }};
    }
    bool has(const std::string& part) {
        std::lock_guard l{mutex};
        for (const auto& t : texts) if (t.find(part) != std::string::npos) return true;
        return false;
    }
    std::size_t closed() { std::lock_guard l{mutex}; return closes.size(); }
    std::size_t count()  { std::lock_guard l{mutex}; return texts.size(); }
};

int main() {
    namespace fs = std::filesystem;
    const fs::path dir = fs::temp_directory_path() /
        ("lp-peer-access-" + std::to_string(std::random_device{}()));
    fs::create_directories(dir);

    {
        core::secrets::set_key_path(dir / "secret.key");
        // Not started: nothing here needs sound, and a CI machine has none.
        audio::AudioEngine engine{audio::EngineConfig{}};
        core::OutputMap    outputs;  outputs.set_path(dir / "outputs.json");
        core::UserStore    users;    users.set_path(dir / "users.json"); users.load();
        core::UserPrefs    prefs;    prefs.set_dir(dir / "prefs");
        core::ServerConfig config;   config.set_path(dir / "liveplay.json");
        core::ProjectState state{engine, outputs};

        net::ControlServerConfig cfg;
        cfg.bind_address       = "127.0.0.1";
        cfg.port               = 0;   // any free one
        cfg.remote_access_file = (dir / "remote-access.json").string();
        // A renderer to serve, so a refused page is refused by the rules.
        fs::create_directories(dir / "web");
        cfg.web_root = (dir / "web").string();
        ControlServer server{engine, state, outputs, users, prefs, config, cfg};

        const auto call = [&](const std::string& method, const std::string& url,
                              const std::string& token = "", const std::string& body = "",
                              const std::string& peer = "p1") {
            return server.handle_peer_request(peer, {method, url, body, token});
        };
        const auto status = [&](const std::string& name, const ControlServer::PeerResponse& r, int want) {
            check(name, r.status == want, std::to_string(r.status) + " " + r.body.substr(0, 120));
        };
        const auto login = [&](const std::string& name, const std::string& password,
                               const std::string& peer = "p1") {
            return call("POST", "/api/auth/login", "",
                        json{{"name", name}, {"password", password}}.dump(), peer);
        };

        Inbox early;
        status("before start: no request", call("GET", "/api/health"), 503);
        check("before start: no socket", server.open_peer_socket("p1", "", early.io()).status == 503);
        server.start();

        std::puts("-- accounts off: nothing at all");
        check("the server comes up", wait_for([&] { return call("GET", "/api/health").status != 503; }));
        status("health", call("GET", "/api/health"), 403);
        status("the show", call("GET", "/api/project"), 403);
        status("GO", call("POST", "/api/transport/go"), 403);
        status("creating the first account", call("POST", "/api/users", "",
               R"({"name":"evil","password":"password1"})"), 403);
        status("turning phone remote on", call("PATCH", "/api/remote", "", R"({"enabled":true})"), 403);
        check("no account was made", users.user_count() == 0);
        check("no socket", server.open_peer_socket("p1", "", early.io()).status == 403);

        users.add_user("boss", "password1", core::UserRole::Admin);
        users.add_user("op", "password2", core::UserRole::Operator);

        std::puts("-- accounts on, not signed in");
        status("health", call("GET", "/api/health"), 200);
        status("does it need a login?", call("GET", "/api/auth/status"), 200);
        status("the show", call("GET", "/api/project"), 401);
        status("GO", call("POST", "/api/transport/go"), 401);
        status("a made-up token", call("GET", "/api/project", "nonsense"), 401);
        status("a token in the URL", call("GET", "/api/project?access_token=x"), 401);
        status("the renderer's files", call("GET", "/index.html"), 403);
        check("no socket", server.open_peer_socket("p1", "", early.io()).status == 401);

        std::puts("-- signed in");
        const auto token_of = [](const ControlServer::PeerResponse& r) {
            const auto j = json::parse(r.body, nullptr, false);
            return j.is_object() ? j.value("token", std::string{}) : std::string{};
        };
        const auto op_login = login("op", "password2");
        status("operator signs in", op_login, 200);
        const std::string op = token_of(op_login), boss = token_of(login("boss", "password1"));
        check("both have a token", !op.empty() && !boss.empty());
        const auto me = call("GET", "/api/auth/me", op);
        status("who am I", me, 200);
        check("answers are JSON", me.content_type == "application/json", me.content_type);
        status("the show", call("GET", "/api/project", op), 200);
        status("a page of items, with a query", call("GET", "/api/project/items?offset=0&limit=5", op), 200);
        const auto page = json::parse(call("GET", "/api/project/items?offset=0&limit=5", op).body);
        check("the query arrives", page.value("limit", 0) == 5, page.dump().substr(0, 100));
        status("show mode", call("POST", "/api/ui/showmode", op, R"({"enabled":true})"), 200);
        status("stop all", call("POST", "/api/transport/stop_all", op, "{}"), 200);
        status("an unknown item", call("POST", "/api/project/items/nope/play", op), 404);

        std::puts("-- never this machine");
        const auto who = json::parse(call("GET", "/api/whoami", op).body);
        check("not local", who.value("isLocal", true) == false);
        check("its address", who.value("clientIp", "") == "webrtc:p1", who.dump());

        std::puts("-- closed to administrators too");
        const std::vector<std::pair<std::string, std::string>> closed = {
            {"GET", "/api/users"}, {"POST", "/api/users"}, {"GET", "/api/users/export"},
            {"GET", "/api/tokens"}, {"POST", "/api/tokens"}, {"GET", "/api/clients"},
            {"PATCH", "/api/auth/required"}, {"GET", "/api/server/config"},
            {"PATCH", "/api/server/config"}, {"GET", "/api/remote"}, {"PATCH", "/api/remote"},
            {"PUT", "/api/outputs"}, {"GET", "/api/fs/list?path=/"}, {"POST", "/api/fs/mkdir"},
            {"POST", "/api/upload"}, {"GET", "/api/file/download?path=/etc/passwd"},
            {"POST", "/api/project/load"}, {"POST", "/api/project/export"},
            {"PUT", "/api/project/document"}, {"GET", "/ws"}, {"GET", "/api/no_such_route"}};
        for (const auto& [method, url] : closed)
            status(method + " " + url, call(method, url, boss, "{}"), 403);
        status("saving to a chosen path",
               call("POST", "/api/project/save", boss, R"({"path":"/tmp/evil.liveplay"})"), 403);
        status("pointing a cue at a file",
               call("PATCH", "/api/project/items/x", boss, R"({"mediaPath":"/etc/passwd"})"), 403);
        status("an unknown method", call("TRACE", "/api/project", boss), 405);
        status("OPTIONS", call("OPTIONS", "/api/project", boss), 405);
        status("a bad peer id", call("GET", "/api/project", boss, "", "127.0.0.1"), 400);
        status("a request over the limit",
               call("PATCH", "/api/prefs", boss, std::string(ControlServer::kMaxPeerMessageBytes + 1, ' ')), 413);

        std::puts("-- API tokens");
        core::UserStore::Principal admin = *users.authenticate("boss", "password1");
        std::string api_token;
        check("one is issued", users.create_api_token("button", admin.id, nullptr, &api_token) ==
                                   core::UserStore::Result::Ok);
        status("refused over the internet", call("POST", "/api/transport/go", api_token), 403);
        check("no socket either", server.open_peer_socket("p1", api_token, early.io()).status == 403);

        std::puts("-- the live connection");
        Inbox a, b;
        const auto sa = server.open_peer_socket("p1", op, a.io());
        const auto sb = server.open_peer_socket("p2", boss, b.io());
        check("opens", sa.status == 200 && sb.status == 200 && sa.socket != sb.socket);
        check("gets the snapshot", wait_for([&] { return a.has("playback_snapshot"); }));
        check("gets the meters", wait_for([&] { return a.has("\"meters\""); }));
        server.peer_socket_message(sa.socket, R"({"type":"ping"})");
        check("answers a command", a.has("pong"));
        check("only to who asked", !b.has("pong"));
        server.peer_socket_message(sa.socket, "not json");
        check("survives nonsense", a.has("\"error\""));
        server.peer_socket_message(sa.socket, R"({"type":"set_show_mode","enabled":false})");
        check("a command reaches the others", wait_for([&] { return b.has("show_mode") || b.has("showMode"); }));

        server.peer_socket_closed(sb.socket, "gone");
        const auto after = b.count();
        std::this_thread::sleep_for(std::chrono::milliseconds(150));
        check("nothing after the end", b.count() == after);
        server.peer_socket_closed(sb.socket, "gone");      // twice is harmless
        server.peer_socket_message(sb.socket, R"({"type":"ping"})");
        check("a closed one is deaf", !b.has("pong"));

        std::puts("-- access taken away while connected");
        Inbox c;
        const auto sc = server.open_peer_socket("p3", boss, c.io());
        users.bump_epoch(admin.id);   // "sign me out everywhere"
        check("signed out everywhere: closed", wait_for([&] { return c.closed() > 0; }));
        check("asked once", (std::this_thread::sleep_for(std::chrono::milliseconds(100)), c.closed() == 1));
        const auto heard = c.count();
        server.peer_socket_message(sc.socket, R"({"type":"ping"})");
        check("and no longer heard", !c.has("pong") && c.count() == heard);
        server.peer_socket_closed(sc.socket, "gone");
        check("the other one stays", a.closed() == 0);

        users.set_auth_required(false);
        check("accounts off: closed", wait_for([&] { return a.closed() == 1; }));
        status("accounts off: no request", call("GET", "/api/project", op), 403);
        server.peer_socket_closed(sa.socket, "gone");
        users.set_auth_required(true);

        std::puts("-- guessing passwords");
        for (int i = 0; i < 5; ++i) login("op", "wrong", "guess" + std::to_string(i));
        status("a new connection doesn't reset the brake", login("op", "wrong", "guess9"), 429);
        status("nor does another way to write the name", login(" OP", "wrong", "guess9"), 429);
        status("others still get in", login("boss", "password1", "guess9"), 200);

        std::puts("-- too much");
        status("an endless address", call("GET", "/" + std::string(3000, 'a'), op), 414);
        status("nested without end", call("PATCH", "/api/buses/master", op,
               R"({"x":)" + std::string(400000, '[') + std::string(400000, ']') + "}"), 400);

        std::puts("-- stopping");
        // Traffic from several sides while the server goes down.
        Inbox d;
        check("connected", server.open_peer_socket("p4", op, d.io()).status == 200);
        std::atomic<bool> done{false};
        std::vector<std::thread> busy;
        for (int t = 0; t < 4; ++t)
            busy.emplace_back([&, t] {
                while (!done) {
                    call("GET", "/api/project", op, "", "busy" + std::to_string(t));
                    Inbox x;
                    const auto s = server.open_peer_socket("busy", op, x.io());
                    if (s.status == 200) {
                        server.peer_socket_message(s.socket, R"({"type":"ping"})");
                        server.peer_socket_closed(s.socket, "gone");
                    }
                }
            });
        std::this_thread::sleep_for(std::chrono::milliseconds(200));
        // Said goodbye while the server closes everything: not called afterwards.
        std::atomic<bool> closing{false}, gone{false}, late{false};
        const auto slow = server.open_peer_socket("p5", op, {
            [](std::string) {},
            [&](const std::string&) {
                closing = true;
                std::this_thread::sleep_for(std::chrono::milliseconds(300));
                if (gone) late = true;
            }});
        check("connected", slow.status == 200);
        std::thread leaving{[&] {
            wait_for([&] { return closing.load(); });
            server.peer_socket_closed(slow.socket, "gone");
            gone = true;
        }};
        server.stop();
        leaving.join();
        check("not called after the goodbye", !late);
        check("the connection is closed", d.closed() == 1);
        status("no request any more", call("GET", "/api/project", op), 503);
        done = true;
        for (auto& t : busy) t.join();
    }

    std::error_code ec;
    fs::remove_all(dir, ec);
    std::printf("\n%s (%d failure%s)\n", failures ? "FAILED" : "OK", failures, failures == 1 ? "" : "s");
    return failures ? 1 : 0;
}
