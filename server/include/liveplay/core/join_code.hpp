// ============================================================================
// join_code.hpp — the code that lets a browser find this server from anywhere
// ============================================================================
// Someone reads "XHF4-SD45-45DH" off the LivePlay screen and types it into the
// join page. From the code both sides work out, on their own:
//
//   * the room, which is all the matchmaker ever sees, and
//   * two keys, one per direction, which seal the WebRTC setup messages
//     (they carry the DTLS fingerprint, so whoever could change them could
//     sit in the middle of the connection).
//
// The code itself goes nowhere. It has 60 random bits and passes through
// Argon2id first, so the room gives the matchmaker no practical way back to it.
//
// The browser's half is client/app/utils/joinCode.ts. Both are held to
// server/tests/data/join_vectors.json: change one and the other must follow.
//
// Pure logic: no files, no sockets. See docs/WEBRTC_REMOTE_PLAN.md.
// ============================================================================
#pragma once

#include <array>
#include <optional>
#include <string>
#include <string_view>

namespace liveplay::core {

// A new code, "XXXX-XXXX-XXXX": digits and capitals without I, L, O and U.
std::string make_join_code();

// What somebody typed, as the 12 characters it stands for: any case, with or
// without dashes and spaces, I and L read as 1 and O as 0. Nullopt if it can't
// be a code.
std::optional<std::string> normalize_join_code(std::string_view typed);

// A random name nobody can guess: 16 letters, digits, '-' or '_'.
std::string random_name();

class JoinSecret {
public:
    // Offers come from the browser, answers from this server. Each has its own
    // key, so one can't be passed off as the other.
    enum class Kind { Offer, Answer };

    // Takes a noticeable fraction of a second and 64 MiB, on purpose. Not for
    // a thread that is in a hurry. Nullopt for a code that isn't one.
    static std::optional<JoinSecret> derive(std::string_view code);
    ~JoinSecret();
    JoinSecret(const JoinSecret&)            = default;
    JoinSecret& operator=(const JoinSecret&) = default;

    const std::string& room() const { return room_; }

    // `session` is the browser's random name for this one attempt. It is bound
    // into both messages, so an answer to an earlier attempt doesn't open.
    std::string seal(Kind kind, std::string_view session, std::string_view plain) const;
    std::optional<std::string> open(Kind kind, std::string_view session, std::string_view box) const;

    // For the test vectors only: a nonce must never be used twice.
    using Nonce = std::array<unsigned char, 24>;
    std::string seal_with(const Nonce& nonce, Kind kind, std::string_view session,
                          std::string_view plain) const;

private:
    JoinSecret() = default;
    using Key = std::array<unsigned char, 32>;
    const Key&  key(Kind kind) const { return kind == Kind::Offer ? offer_key_ : answer_key_; }
    std::string bound(Kind kind, std::string_view session) const;

    std::string room_;
    Key         offer_key_{};
    Key         answer_key_{};
};

} // namespace liveplay::core
