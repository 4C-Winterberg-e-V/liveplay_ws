#include "liveplay/core/join_code.hpp"

#include <sodium.h>

#include <cstdint>
#include <cstring>
#include <stdexcept>
#include <vector>

namespace liveplay::core {
namespace {

constexpr std::string_view kAlphabet = "0123456789ABCDEFGHJKMNPQRSTVWXYZ";
static_assert(kAlphabet.size() == 32);
constexpr std::size_t kCodeLength = 12;

// Fixed, because the browser has nothing but the code to start from. What a
// salt is for, making one guess count for one target only, the 60 random bits
// of the code do here.
constexpr std::string_view kSalt = "liveplay-join-v1";
static_assert(kSalt.size() == crypto_pwhash_SALTBYTES);
constexpr unsigned long long kPasses = 3;
constexpr std::size_t        kMemory = 64 * 1024 * 1024;

constexpr char        kContext[] = "lpjoinv1";
constexpr std::size_t kRoomBytes = 16;
constexpr std::size_t kTag       = crypto_aead_xchacha20poly1305_ietf_ABYTES;
constexpr int         kBase64    = sodium_base64_VARIANT_URLSAFE_NO_PADDING;

const unsigned char* bytes(std::string_view s) {
    return reinterpret_cast<const unsigned char*>(s.data());
}

std::string base64(const unsigned char* data, std::size_t size) {
    std::string out(sodium_base64_ENCODED_LEN(size, kBase64), '\0');
    sodium_bin2base64(out.data(), out.size(), data, size, kBase64);
    out.resize(std::strlen(out.c_str()));
    return out;
}

} // namespace

std::string make_join_code() {
    if (sodium_init() < 0) throw std::runtime_error("libsodium is not available");
    std::string code;
    for (std::size_t i = 0; i < kCodeLength; ++i) {
        if (i && i % 4 == 0) code += '-';
        code += kAlphabet[randombytes_uniform(static_cast<std::uint32_t>(kAlphabet.size()))];
    }
    return code;
}

std::string random_name() {
    if (sodium_init() < 0) throw std::runtime_error("libsodium is not available");
    unsigned char raw[12];
    randombytes_buf(raw, sizeof raw);
    return base64(raw, sizeof raw);
}

std::optional<std::string> normalize_join_code(std::string_view typed) {
    std::string code;
    for (char c : typed) {
        if (c == '-' || c == ' ') continue;
        if (c >= 'a' && c <= 'z') c = static_cast<char>(c - 'a' + 'A');
        if (c == 'I' || c == 'L') c = '1';
        if (c == 'O') c = '0';
        if (kAlphabet.find(c) == std::string_view::npos || code.size() == kCodeLength)
            return std::nullopt;
        code += c;
    }
    if (code.size() != kCodeLength) return std::nullopt;
    return code;
}

std::optional<JoinSecret> JoinSecret::derive(std::string_view typed) {
    const auto code = normalize_join_code(typed);
    if (!code || sodium_init() < 0) return std::nullopt;
    unsigned char master[crypto_kdf_KEYBYTES];
    if (crypto_pwhash(master, sizeof master, code->data(), code->size(), bytes(kSalt),
                      kPasses, kMemory, crypto_pwhash_ALG_ARGON2ID13) != 0)
        return std::nullopt;   // out of memory
    JoinSecret s;
    unsigned char room[kRoomBytes];
    crypto_kdf_derive_from_key(room, sizeof room, 1, kContext, master);
    crypto_kdf_derive_from_key(s.offer_key_.data(), s.offer_key_.size(), 2, kContext, master);
    crypto_kdf_derive_from_key(s.answer_key_.data(), s.answer_key_.size(), 3, kContext, master);
    sodium_memzero(master, sizeof master);
    s.room_ = base64(room, sizeof room);
    return s;
}

JoinSecret::~JoinSecret() {
    sodium_memzero(offer_key_.data(), offer_key_.size());
    sodium_memzero(answer_key_.data(), answer_key_.size());
}

std::string JoinSecret::bound(Kind kind, std::string_view session) const {
    std::string out = kind == Kind::Offer ? "offer|" : "answer|";
    out += room_;
    out += '|';
    out += session;
    return out;
}

std::string JoinSecret::seal_with(const Nonce& nonce, Kind kind, std::string_view session,
                                  std::string_view plain) const {
    static_assert(std::tuple_size_v<Nonce> == crypto_aead_xchacha20poly1305_ietf_NPUBBYTES);
    const std::string ad = bound(kind, session);
    std::vector<unsigned char> box(nonce.size() + plain.size() + kTag);
    std::memcpy(box.data(), nonce.data(), nonce.size());
    crypto_aead_xchacha20poly1305_ietf_encrypt(box.data() + nonce.size(), nullptr,
                                               bytes(plain), plain.size(), bytes(ad), ad.size(),
                                               nullptr, nonce.data(), key(kind).data());
    return base64(box.data(), box.size());
}

std::string JoinSecret::seal(Kind kind, std::string_view session, std::string_view plain) const {
    Nonce nonce;
    randombytes_buf(nonce.data(), nonce.size());
    return seal_with(nonce, kind, session, plain);
}

std::optional<std::string> JoinSecret::open(Kind kind, std::string_view session,
                                            std::string_view text) const {
    std::vector<unsigned char> box(text.size());
    std::size_t size = 0;
    if (sodium_base642bin(box.data(), box.size(), text.data(), text.size(), nullptr, &size,
                          nullptr, kBase64) != 0)
        return std::nullopt;
    constexpr std::size_t kNonce = crypto_aead_xchacha20poly1305_ietf_NPUBBYTES;
    if (size < kNonce + kTag) return std::nullopt;
    const std::string ad = bound(kind, session);
    std::string plain(size - kNonce - kTag, '\0');
    if (crypto_aead_xchacha20poly1305_ietf_decrypt(
            reinterpret_cast<unsigned char*>(plain.data()), nullptr, nullptr,
            box.data() + kNonce, size - kNonce, bytes(ad), ad.size(),
            box.data(), key(kind).data()) != 0)
        return std::nullopt;
    return plain;
}

} // namespace liveplay::core
