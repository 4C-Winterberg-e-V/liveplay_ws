#include "liveplay/core/peer_protocol.hpp"

#include <algorithm>
#include <array>

namespace liveplay::core {
namespace {
constexpr std::size_t kMaxPartial = 16;                    // messages begun and not finished
constexpr std::size_t kMaxHeld    = 4 * kPeerMessageMax;   // and their bytes

template <std::size_t N>
bool one_of(std::string_view s, const std::array<std::string_view, N>& list) {
    return std::find(list.begin(), list.end(), s) != list.end();
}
} // namespace

std::string make_peer_frame(std::uint32_t id, bool more, std::string_view payload) {
    std::string f;
    f.reserve(kPeerFrameHeader + payload.size());
    f += more ? '\1' : '\0';
    for (int shift = 24; shift >= 0; shift -= 8) f += static_cast<char>((id >> shift) & 0xff);
    f += payload;
    return f;
}

std::optional<PeerMessage> PeerFrameReader::push(std::string_view frame) {
    if (broken_) return std::nullopt;
    const auto fail = [this]() -> std::optional<PeerMessage> {
        broken_ = true;
        partial_.clear();
        return std::nullopt;
    };
    if (frame.size() < kPeerFrameHeader || frame.size() > kPeerFrameHeader + kPeerFramePayload ||
        (frame[0] != '\0' && frame[0] != '\1'))
        return fail();
    std::uint32_t id = 0;
    for (std::size_t i = 1; i < kPeerFrameHeader; ++i)
        id = (id << 8) | static_cast<unsigned char>(frame[i]);
    const auto payload = frame.substr(kPeerFrameHeader);
    const bool more    = frame[0] == '\1';

    auto it = partial_.find(id);
    if (it == partial_.end()) {
        if (!more) return PeerMessage{id, std::string{payload}};
        if (partial_.size() >= kMaxPartial) return fail();
        it = partial_.emplace(id, std::string{}).first;
    }
    held_ += payload.size();
    if (it->second.size() + payload.size() > kPeerMessageMax || held_ > kMaxHeld) return fail();
    it->second += payload;
    if (more) return std::nullopt;
    PeerMessage whole{id, std::move(it->second)};
    partial_.erase(it);
    held_ -= whole.data.size();
    return whole;
}

bool peer_request_expires(std::string_view method, std::string_view path) {
    if (method != "POST") return false;
    if (path == "/api/preview") return true;
    if (!path.starts_with("/api/transport/") && !path.starts_with("/api/project/items/") &&
        !path.starts_with("/api/cues/"))
        return false;
    // Named are the exceptions, so a route added later is on the safe side.
    static constexpr std::array<std::string_view, 8> kAlways = {
        "stop", "stop_all", "stop_current", "panic", "pause", "gain", "fade", "reorder"};
    return !one_of(path.substr(path.rfind('/') + 1), kAlways);
}

bool peer_message_expires(std::string_view type) {
    static constexpr std::array<std::string_view, 14> kAlways = {
        "stop", "stop_all", "stop_current", "pause", "gain", "fade", "ping",
        "set_next_item", "set_selection", "set_show_mode", "set_locale",
        "set_analyser", "set_meter_hz", "set_view"};
    return !one_of(type, kAlways);
}

} // namespace liveplay::core
