#include "liveplay/core/peer_policy.hpp"

#include <algorithm>
#include <nlohmann/json.hpp>
#include <vector>

namespace liveplay::core {
namespace {

constexpr std::string_view kPeerPrefix = "webrtc:";

struct Rule {
    std::string_view method;
    // Segments; "*" is exactly one of any, a final "**" is one or more.
    std::string_view path;
    // Top-level keys the JSON body must not have.
    std::vector<std::string_view> without = {};
};

const std::vector<Rule>& rules() {
    // A cue's file, what it sends to other devices, and a group's contents
    // (whole cues, files included).
    static const std::vector<std::string_view> kCueWiring = {
        "mediaPath", "mediaServerPath", "mediaFileName", "events", "children"};
    static const std::vector<Rule> r = {
        // Signing in, and the person's own profile
        {"GET",    "/api/health"},
        {"GET",    "/api/whoami"},
        {"GET",    "/api/auth/status"},
        {"GET",    "/api/remote/status"},
        {"POST",   "/api/auth/login"},
        {"GET",    "/api/auth/me"},
        {"POST",   "/api/auth/logout_all"},
        {"GET",    "/api/prefs"},
        {"PATCH",  "/api/prefs"},

        // Transport and selection
        {"GET",    "/api/state/summary"},
        {"GET",    "/api/engine/stats"},
        {"POST",   "/api/transport/**"},
        {"GET",    "/api/selection"},
        {"POST",   "/api/selection"},
        {"POST",   "/api/project/items/*/play"},
        {"POST",   "/api/project/items/*/pause"},
        {"POST",   "/api/project/items/*/resume"},
        {"POST",   "/api/project/items/*/seek"},
        {"POST",   "/api/project/items/*/stop"},
        {"POST",   "/api/project/items/by-index/**"},
        {"GET",    "/api/cues"},
        {"GET",    "/api/cues/*"},
        {"POST",   "/api/cues/*/play"},
        {"POST",   "/api/cues/*/stop"},
        {"POST",   "/api/cues/*/gain"},
        {"POST",   "/api/cues/*/fade"},
        {"GET",    "/api/preview"},
        {"POST",   "/api/preview"},
        {"DELETE", "/api/preview"},
        {"POST",   "/api/preview/mono"},
        {"GET",    "/api/ui/showmode"},
        {"POST",   "/api/ui/showmode"},
        {"GET",    "/api/ui/locale"},

        // The show, as it is open now
        {"GET",    "/api/project"},
        {"GET",    "/api/project/header"},
        {"GET",    "/api/project/progress"},
        {"GET",    "/api/project/items"},
        {"GET",    "/api/project/tabs"},
        {"GET",    "/api/project/cart-keys"},
        {"GET",    "/api/cart/pages"},
        {"GET",    "/api/media/missing"},
        {"GET",    "/api/waveform/*"},
        {"GET",    "/api/events/plugins"},
        {"GET",    "/api/events/connections"},
        {"PATCH",  "/api/project/items/*", kCueWiring},
        {"POST",   "/api/project/items/reorder"},
        {"POST",   "/api/project/cart"},
        {"DELETE", "/api/project/cart/*"},
        // To where the show already is, as the server has it. A whole
        // document could name any file on the computer.
        {"POST",   "/api/project/save", {"path", "document"}},

        // Levels
        {"GET",    "/api/buses"},
        {"GET",    "/api/buses/*"},
        // Which device a bus plays on is the computer's wiring.
        {"PATCH",  "/api/buses/*", {"output"}},
        {"POST",   "/api/buses/*/pan"},
        {"POST",   "/api/buses/*/dsp"},
        {"POST",   "/api/buses/*/pfl"},
        {"POST",   "/api/buses/pfl/clear"},
        {"POST",   "/api/monitor/mono"},
        {"GET",    "/api/mixers"},
        {"POST",   "/api/mixers/*/gain"},
        {"POST",   "/api/mixers/*/mute"},
        {"GET",    "/api/master/**"},
        {"POST",   "/api/master/**"},
    };
    return r;
}

bool path_matches(std::string_view pattern, std::string_view path) {
    // Both start with '/'. Compared one segment at a time.
    while (!pattern.empty() && !path.empty()) {
        pattern.remove_prefix(1);
        path.remove_prefix(1);
        const auto want = pattern.substr(0, pattern.find('/'));
        const auto have = path.substr(0, path.find('/'));
        if (have.empty()) return false;
        if (want == "**") return true;
        if (want != "*" && want != have) return false;
        pattern.remove_prefix(want.size());
        path.remove_prefix(have.size());
    }
    return pattern.empty() && path.empty();
}

bool body_is_without(std::string_view body, const std::vector<std::string_view>& keys) {
    if (keys.empty() || body.empty()) return true;
    const auto j = nlohmann::json::parse(body, nullptr, /*allow_exceptions=*/false);
    if (!j.is_object()) return false;   // unreadable, so not known to be harmless
    return std::none_of(keys.begin(), keys.end(),
                        [&](std::string_view k) { return j.contains(k); });
}

} // namespace

bool valid_peer_id(std::string_view id) {
    return !id.empty() && id.size() <= 64 &&
           std::all_of(id.begin(), id.end(), [](char c) {
               return (c >= 'a' && c <= 'z') || (c >= 'A' && c <= 'Z') ||
                      (c >= '0' && c <= '9') || c == '-' || c == '_';
           });
}

std::string peer_address(std::string_view id) {
    return std::string{kPeerPrefix} + std::string{id};
}

bool is_peer_address(std::string_view address) {
    return address.starts_with(kPeerPrefix);
}

std::string login_throttle_key(std::string_view address) {
    return is_peer_address(address) ? std::string{kPeerPrefix} : std::string{address};
}

bool peer_may_request(std::string_view method, std::string_view path, std::string_view body) {
    if (path.empty() || path.front() != '/') return false;
    return std::any_of(rules().begin(), rules().end(), [&](const Rule& r) {
        return r.method == method && path_matches(r.path, path) && body_is_without(body, r.without);
    });
}

} // namespace liveplay::core
