// ============================================================================
// internet_access.hpp — remote access over the internet: on/off and its code
// ============================================================================
// Off until an administrator turns it on, which makes a join code
// (join_code.hpp). The code doesn't expire: it stays valid until somebody
// replaces it or turns this off, and turning it on again makes a new one.
//
// Beside the code is the host token, a random secret this server shows the
// matchmaker so that nobody else who knows the code can take its room.
//
// Storage: `internet-access.json` in the server data directory, owner-only on
// POSIX. Code and token are sealed with this machine's key (secrets.hpp), so a
// copied file is worth nothing elsewhere. Neither is ever logged.
//
// Thread-safe; one mutex, never held while calling out.
// ============================================================================
#pragma once

#include <filesystem>
#include <mutex>
#include <optional>
#include <string>

namespace liveplay::core {

class InternetAccess {
public:
    struct Access {
        std::string code;         // "XXXX-XXXX-XXXX"
        std::string host_token;   // base64url, 32 random bytes
    };

    // `path` empty: in memory only (tests). Load after secrets::set_key_path().
    // False when there was a file that couldn't be used; access is then off.
    void set_path(std::filesystem::path path);
    bool load();

    // Nullopt while off.
    std::optional<Access> access() const;

    // Both change nothing and return false when it can't be stored: a code
    // that is gone after a restart would lock people out in the middle of a
    // show. enable() while on keeps the code; replace() while off is refused.
    bool enable();
    bool replace();
    // Off at once, whatever the disk says. False means the file still holds
    // the old code, and a restart would bring it back: say so.
    bool disable();

private:
    bool save_locked(const std::optional<Access>& next) const;
    bool renew_locked();

    mutable std::mutex    mutex_;
    std::filesystem::path path_;
    std::optional<Access> access_;
};

} // namespace liveplay::core
