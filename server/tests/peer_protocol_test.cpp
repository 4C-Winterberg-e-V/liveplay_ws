// Frames on the WebRTC data channels, and which commands expire
// (core/peer_protocol.hpp).
#include "liveplay/core/peer_protocol.hpp"

#include <cstdio>
#include <string>

using namespace liveplay::core;

static int failures = 0;
static void check(const std::string& name, bool ok) {
    std::printf("%s  %s\n", ok ? "PASS" : "FAIL", name.c_str());
    if (!ok) ++failures;
}

int main() {
    std::puts("-- frames");
    {
        const auto f = make_peer_frame(0x01020304, true, "hi");
        check("layout", f == std::string("\1\1\2\3\4hi", 7));
        PeerFrameReader r;
        auto m = r.push(make_peer_frame(7, false, "whole"));
        check("one frame", m && m->id == 7 && m->data == "whole");
        m = r.push(make_peer_frame(9, false, ""));
        check("an empty message", m && m->id == 9 && m->data.empty());
        check("begun", !r.push(make_peer_frame(1, true, "a")) && !r.push(make_peer_frame(2, true, "x")));
        m = r.push(make_peer_frame(2, false, "y"));
        check("mixed: the second is done first", m && m->id == 2 && m->data == "xy");
        m = r.push(make_peer_frame(1, false, "b"));
        check("mixed: then the first", m && m->id == 1 && m->data == "ab");
        check("nothing wrong so far", !r.broken());
        const auto high = r.push(make_peer_frame(0xfffffffe, false, "z"));
        check("a high id", high && high->id == 0xfffffffe);
    }
    const auto breaks = [](const char* name, auto&& feed) {
        PeerFrameReader r;
        feed(r);
        check(std::string{"refused: "} + name,
              r.broken() && !r.push(make_peer_frame(1, false, "later")));
    };
    breaks("empty", [](auto& r) { r.push(""); });
    breaks("too short", [](auto& r) { r.push(std::string_view("\0\0\0\0", 4)); });
    breaks("unknown flag", [](auto& r) { r.push(std::string_view("\2\0\0\0\0x", 6)); });
    breaks("a frame too large",
           [](auto& r) { r.push(make_peer_frame(1, false, std::string(kPeerFramePayload + 1, 'x'))); });
    const std::string full(kPeerFramePayload, 'x');
    breaks("a message without end", [&](auto& r) {
        for (std::size_t n = 0; n <= kPeerMessageMax; n += full.size()) r.push(make_peer_frame(1, true, full));
    });
    breaks("too many begun", [](auto& r) {
        for (std::uint32_t i = 0; i < 17; ++i) r.push(make_peer_frame(i, true, "x"));
    });
    {
        PeerFrameReader r;
        std::size_t whole = 0;
        for (std::uint32_t i = 0; i < 20; ++i) {   // far more than may be held at once
            for (std::size_t n = 0; n + full.size() < kPeerMessageMax; n += full.size())
                r.push(make_peer_frame(i, true, full));
            if (r.push(make_peer_frame(i, false, ""))) ++whole;
        }
        check("large ones one after the other", whole == 20 && !r.broken());
    }

    std::puts("-- what expires");
    for (const char* p : {"/api/transport/go", "/api/transport/play_selected", "/api/transport/pause_toggle",
                          "/api/transport/cart/1/2/play", "/api/transport/something_new",
                          "/api/project/items/x/play", "/api/project/items/x/resume",
                          "/api/project/items/x/seek", "/api/project/items/by-index/1/2",
                          "/api/cues/x/play", "/api/preview"})
        check(std::string{"POST "} + p, peer_request_expires("POST", p));
    std::puts("-- what doesn't");
    for (const char* p : {"/api/transport/stop_all", "/api/transport/stop_current", "/api/transport/panic",
                          "/api/transport/cart/1/2/stop", "/api/project/items/x/stop",
                          "/api/project/items/x/pause", "/api/cues/x/stop", "/api/cues/x/gain",
                          "/api/auth/login", "/api/project/save", "/api/buses/x/pan"})
        check(std::string{"POST "} + p, !peer_request_expires("POST", p));
    check("GET", !peer_request_expires("GET", "/api/project/items/x"));
    check("DELETE /api/preview", !peer_request_expires("DELETE", "/api/preview"));
    check("PATCH", !peer_request_expires("PATCH", "/api/project/items/x"));
    for (const char* t : {"play", "go", "resume", "seek", "select_step", "something_new", ""})
        check(std::string{"message expires: '"} + t + "'", peer_message_expires(t));
    for (const char* t : {"stop", "stop_all", "stop_current", "pause", "gain", "ping", "set_meter_hz"})
        check(std::string{"message doesn't: "} + t, !peer_message_expires(t));

    std::printf("\n%s\n", failures ? "FAILED" : "ALL PASSED");
    return failures ? 1 : 0;
}
