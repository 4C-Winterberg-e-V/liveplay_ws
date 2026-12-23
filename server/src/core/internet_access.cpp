#include "liveplay/core/internet_access.hpp"

#include "liveplay/core/join_code.hpp"
#include "liveplay/core/secrets.hpp"

#include <nlohmann/json.hpp>
#include <sodium.h>

#include <cstring>
#include <fstream>
#include <stdexcept>
#include <system_error>

#if !defined(_WIN32)
#  include <sys/stat.h>
#endif

namespace liveplay::core {
namespace fs = std::filesystem;
using nlohmann::json;

namespace {
constexpr std::string_view kCodeBinding  = "internet-access|code";
constexpr std::string_view kTokenBinding = "internet-access|host-token";

std::string make_host_token() {
    unsigned char raw[32];
    randombytes_buf(raw, sizeof raw);
    constexpr int kVariant = sodium_base64_VARIANT_URLSAFE_NO_PADDING;
    char text[sodium_base64_ENCODED_LEN(sizeof raw, kVariant)];
    sodium_bin2base64(text, sizeof text, raw, sizeof raw, kVariant);
    return text;
}
} // namespace

void InternetAccess::set_path(fs::path path) {
    std::lock_guard lock{mutex_};
    path_ = std::move(path);
}

bool InternetAccess::load() {
    std::lock_guard lock{mutex_};
    access_.reset();
    std::error_code ec;
    if (path_.empty() || !fs::exists(path_, ec)) return true;
    secrets::ensure_key(/*create=*/false);
    try {
        std::ifstream in{path_, std::ios::binary};
        const auto j = json::parse(in);
        if (!j.at("enabled").get<bool>()) return true;
        auto code  = secrets::open(j.at("code").get<std::string>(), kCodeBinding);
        auto token = secrets::open(j.at("hostToken").get<std::string>(), kTokenBinding);
        // Sealed on another machine, altered, or the key is gone. The file is
        // left alone: the key may only be locked right now.
        if (!code || !token || !normalize_join_code(*code)) return false;
        access_ = Access{std::move(*code), std::move(*token)};
        return true;
    } catch (const std::exception&) {
        return false;
    }
}

std::optional<InternetAccess::Access> InternetAccess::access() const {
    std::lock_guard lock{mutex_};
    return access_;
}

bool InternetAccess::renew_locked() {
    if (sodium_init() < 0) return false;
    Access next{make_join_code(), make_host_token()};
    if (!save_locked(next)) return false;
    access_ = std::move(next);
    return true;
}

bool InternetAccess::enable() {
    std::lock_guard lock{mutex_};
    return access_ || renew_locked();
}

bool InternetAccess::replace() {
    std::lock_guard lock{mutex_};
    return access_ && renew_locked();
}

bool InternetAccess::disable() {
    std::lock_guard lock{mutex_};
    access_.reset();
    return save_locked(std::nullopt);
}

bool InternetAccess::save_locked(const std::optional<Access>& next) const {
    if (path_.empty()) return true;
    json j{{"version", 1}, {"enabled", next.has_value()}};
    if (next) {
        if (!secrets::ensure_key()) return false;
        const auto code  = secrets::seal(next->code, kCodeBinding);
        const auto token = secrets::seal(next->host_token, kTokenBinding);
        if (!code || !token) return false;
        j["code"]      = *code;
        j["hostToken"] = *token;
    }
    std::error_code ec;
    if (path_.has_parent_path()) fs::create_directories(path_.parent_path(), ec);
    fs::path tmp = path_;
    tmp += ".tmp";
    {
        std::ofstream out{tmp, std::ios::binary | std::ios::trunc};
        out << j.dump(2);
        out.flush();
        if (!out) return false;
    }
#if !defined(_WIN32)
    ::chmod(tmp.c_str(), S_IRUSR | S_IWUSR);
#endif
    fs::rename(tmp, path_, ec);
    if (ec) {
        std::error_code ignored;
        fs::remove(tmp, ignored);
        return false;
    }
    return true;
}

} // namespace liveplay::core
