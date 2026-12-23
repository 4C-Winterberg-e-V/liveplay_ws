#include "liveplay/core/peer_policy.hpp"

#include <algorithm>
#include <map>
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
    // What the body must be, where that is the shorter list.
    bool (*body_ok)(const nlohmann::json&) = nullptr;
};

using nlohmann::json;
bool text(const json& v)   { return v.is_string(); }
bool number(const json& v) { return v.is_number(); }
bool whole(const json& v)  { return v.is_number_integer(); }
bool flag(const json& v)   { return v.is_boolean(); }

using Fields = std::map<std::string_view, bool (*)(const json&)>;
bool only(const json& v, const Fields& fields) {
    return v.is_object() && std::all_of(v.items().begin(), v.items().end(), [&](const auto& kv) {
        const auto f = fields.find(kv.key());
        return f != fields.end() && f->second(kv.value());
    });
}
template <bool (*Each)(const json&)>
bool list_of(const json& v) { return v.is_array() && std::all_of(v.begin(), v.end(), Each); }

bool behaviour(const json& v) {
    static const Fields f = {{"action", text}, {"targetUuid", text}, {"targetIndex", list_of<whole>}};
    return only(v, f);
}
bool ducking(const json& v) {
    static const Fields f = {{"mode", text}, {"duckLevel", number}, {"duckFadeIn", number}, {"duckFadeOut", number}};
    return only(v, f);
}
bool automation_point(const json& v) {
    static const Fields f = {{"t", number}, {"db", number}};
    return only(v, f) && v.size() == f.size();
}
bool automation(const json& v) {
    static const Fields f = {{"enabled", flag}, {"points", list_of<automation_point>}};
    return only(v, f);
}

// What of a cue may be edited. Not its file, what it sends to other devices, or
// a group's contents (whole cues, files included). The same list as in
// client/app/utils/peerItemPatch.ts, which a test compares.
bool cue_edit(const json& v) {
    static const Fields f = {
        {"displayName", text}, {"color", text}, {"tabId", text}, {"busId", text},
        {"inPoint", number}, {"outPoint", number}, {"duration", number}, {"volume", number},
        {"fadeOutDuration", number}, {"playFade", number}, {"stopFade", number}, {"crossFade", number},
        {"manualStopFade", number}, {"loopCrossfade", number}, {"advanceDelay", number},
        {"startNextEnabled", flag}, {"startNextTime", number}, {"startNextFadeOut", flag},
        {"ltcEnabled", flag}, {"ltcStartTimecode", text}, {"ltcFrameRate", whole},
        {"startBehavior", behaviour}, {"endBehavior", behaviour}, {"duckingBehavior", ducking},
        {"volumeAutomation", automation}, {"isExpanded", flag},
    };
    return only(v, f);
}

const std::vector<Rule>& rules() {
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
        {"PATCH",  "/api/project/items/*", {}, cue_edit},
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

bool body_allowed(std::string_view body, const Rule& r) {
    if ((r.without.empty() && !r.body_ok) || body.empty()) return true;
    const auto j = json::parse(body, nullptr, /*allow_exceptions=*/false);
    if (!j.is_object()) return false;   // unreadable, so not known to be harmless
    if (r.body_ok && !r.body_ok(j)) return false;
    return std::none_of(r.without.begin(), r.without.end(),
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

std::string login_throttle_key(std::string_view address, std::string_view account) {
    if (!is_peer_address(address)) return std::string{address};
    // The same for every way of writing a name that signs in as the same person.
    const auto space = [](char c) { return c == ' ' || (c >= '\t' && c <= '\r'); };
    while (!account.empty() && space(account.front())) account.remove_prefix(1);
    while (!account.empty() && space(account.back()))  account.remove_suffix(1);
    std::string key{kPeerPrefix};
    for (const char c : account.substr(0, 200)) key += c >= 'A' && c <= 'Z' ? static_cast<char>(c + 32) : c;
    return key;
}

bool nested_deeper_than(std::string_view json, int levels) {
    int  depth  = 0;
    bool quoted = false;
    for (std::size_t i = 0; i < json.size(); ++i) {
        const char c = json[i];
        if (quoted) {
            if (c == '\\') ++i;
            else if (c == '"') quoted = false;
        } else if (c == '"') {
            quoted = true;
        } else if (c == '[' || c == '{') {
            if (++depth > levels) return true;
        } else if (c == ']' || c == '}') {
            --depth;
        }
    }
    return false;
}

bool peer_may_request(std::string_view method, std::string_view path, std::string_view body) {
    if (path.empty() || path.front() != '/') return false;
    return std::any_of(rules().begin(), rules().end(), [&](const Rule& r) {
        return r.method == method && path_matches(r.path, path) && body_allowed(body, r);
    });
}

} // namespace liveplay::core
