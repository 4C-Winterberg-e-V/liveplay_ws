// What a browser on the internet may ask for (core/peer_policy.hpp).
#include "liveplay/core/peer_policy.hpp"

#include <cstdio>
#include <string>

using namespace liveplay::core;

static int failures = 0;
static void check(const std::string& name, bool ok) {
    std::printf("%s  %s\n", ok ? "PASS" : "FAIL", name.c_str());
    if (!ok) ++failures;
}
static void allowed(const char* method, const char* path, const char* body = "") {
    check(std::string{"allowed: "} + method + " " + path + " " + body, peer_may_request(method, path, body));
}
static void refused(const char* method, const char* path, const char* body = "") {
    check(std::string{"refused: "} + method + " " + path + " " + body, !peer_may_request(method, path, body));
}

int main() {
    std::puts("-- ids and addresses");
    check("a plain id", valid_peer_id("a1-B_2"));
    check("an empty id", !valid_peer_id(""));
    check("a long id", !valid_peer_id(std::string(65, 'a')));
    check("a line break in an id", !valid_peer_id("a\nb"));
    check("address", peer_address("7") == "webrtc:7" && is_peer_address("webrtc:7"));
    check("IP addresses are not peers", !is_peer_address("127.0.0.1") && !is_peer_address("::1") && !is_peer_address(""));
    check("sign-ins of all peers count together", login_throttle_key("webrtc:1") == login_throttle_key("webrtc:2"));
    check("sign-ins by address stay apart", login_throttle_key("10.0.0.1") != login_throttle_key("10.0.0.2"));

    std::puts("-- running the show");
    allowed("POST", "/api/auth/login", "{}");
    allowed("POST", "/api/transport/go");
    allowed("POST", "/api/transport/cart/1/2/play");
    allowed("POST", "/api/transport/stop_all");
    allowed("POST", "/api/project/items/abc/play");
    allowed("GET",  "/api/project");
    allowed("GET",  "/api/waveform/abc");
    allowed("PATCH", "/api/buses/main", R"({"gainDb":-3})");
    allowed("PATCH", "/api/project/items/abc", R"({"volume":0.5})");
    allowed("POST", "/api/project/save", "{}");
    allowed("PATCH", "/api/prefs", R"({"theme":"dark"})");

    std::puts("-- files, accounts, tokens, settings");
    for (const char* m : {"GET", "POST", "PUT", "PATCH", "DELETE"}) {
        for (const char* p : {"/api/fs/list", "/api/fs/mkdir", "/api/upload", "/api/file/download",
                              "/api/copy_to_media", "/api/metadata", "/api/waveform_path",
                              "/api/waveform_generate", "/api/media/locate", "/api/project/load",
                              "/api/project/import", "/api/project/export", "/api/project/document",
                              "/api/project/close", "/api/project/settings", "/api/users", "/api/users/1",
                              "/api/users/export", "/api/tokens", "/api/tokens/1", "/api/clients",
                              "/api/auth/required", "/api/auth/me/avatar", "/api/server/config",
                              "/api/remote", "/api/outputs", "/api/devices", "/api/devices/open",
                              "/api/routing/master_to_device", "/api/events/test", "/api/events/discover",
                              "/api/events/options", "/ws", "/", "/index.html", "/api/new_route"})
            refused(m, p);
    }
    refused("PUT", "/api/events/connections", "{}");
    refused("POST", "/api/cues", R"({"file_path":"/etc/passwd"})");
    refused("POST", "/api/project/items", "{}");
    refused("POST", "/api/buses", "{}");

    std::puts("-- a file path or wiring inside an allowed route");
    refused("POST",  "/api/project/save", R"({"path":"/tmp/x.liveplay"})");
    refused("POST",  "/api/project/save", R"({"document":{}})");
    refused("PATCH", "/api/project/items/abc", R"({"volume":1,"mediaPath":"/etc/passwd"})");
    refused("PATCH", "/api/project/items/abc", R"({"mediaServerPath":"/etc/passwd"})");
    refused("PATCH", "/api/project/items/abc", R"({"events":[]})");
    refused("PATCH", "/api/project/items/abc", R"({"children":[]})");
    refused("PATCH", "/api/buses/main", R"({"output":"HDMI"})");
    refused("PATCH", "/api/project/items/abc", "not json");
    refused("PATCH", "/api/project/items/abc", R"([{"mediaPath":"x"}])");

    std::puts("-- odd requests");
    refused("OPTIONS", "/api/project");
    refused("HEAD", "/api/project");
    refused("get", "/api/project");
    refused("GET", "");
    refused("GET", "api/project");
    refused("GET", "/api/project/");
    refused("GET", "//api/project");
    refused("GET", "/api/waveform");
    refused("GET", "/api/waveform/a/b");
    refused("GET", "/api/waveform/");
    refused("POST", "/api/transport");
    refused("POST", "/api/transport/");
    refused("GET", "/api/healthy");
    refused("GET", "/api/project/items/../../fs/list");

    std::printf("\n%s (%d failure%s)\n", failures ? "FAILED" : "OK", failures, failures == 1 ? "" : "s");
    return failures ? 1 : 0;
}
