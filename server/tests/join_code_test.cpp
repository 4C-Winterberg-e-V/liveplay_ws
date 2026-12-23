// The join code and the seal on the WebRTC setup messages (core/join_code.hpp),
// held to the same vectors as the browser's half.
#include "liveplay/core/join_code.hpp"

#include <nlohmann/json.hpp>

#include <cstdio>
#include <fstream>
#include <set>
#include <string>

using namespace liveplay::core;
using Kind = JoinSecret::Kind;

static int failures = 0;
static void check(const std::string& name, bool ok) {
    std::printf("%s  %s\n", ok ? "PASS" : "FAIL", name.c_str());
    if (!ok) ++failures;
}

static JoinSecret::Nonce nonce_from(const std::string& hex) {
    JoinSecret::Nonce n{};
    for (std::size_t i = 0; i < n.size(); ++i)
        n[i] = static_cast<unsigned char>(std::stoi(hex.substr(2 * i, 2), nullptr, 16));
    return n;
}

int main(int argc, char** argv) {
    if (argc != 2) { std::puts("usage: join_code_test <join_vectors.json>"); return 2; }
    std::ifstream in{argv[1]};
    const auto vectors = nlohmann::json::parse(in);

    std::puts("-- making and reading codes");
    std::set<std::string> seen;
    bool shaped = true;
    for (int i = 0; i < 1000; ++i) {
        const auto code = make_join_code();
        const auto read = normalize_join_code(code);
        shaped = shaped && code.size() == 14 && code[4] == '-' && code[9] == '-' && read &&
                 *read == code.substr(0, 4) + code.substr(5, 4) + code.substr(10);
        seen.insert(code);
    }
    check("new codes read back as themselves", shaped);
    check("new codes differ", seen.size() == 1000);
    for (const auto& v : vectors.at("typed")) {
        const auto got = normalize_join_code(v.at("text").get<std::string>());
        check("typed: '" + v.at("text").get<std::string>() + "'",
              v.at("code").is_null() ? !got : got && *got == v.at("code").get<std::string>());
    }

    std::puts("-- the same as the browser");
    for (const auto& v : vectors.at("sealed")) {
        const auto text = [&](const char* k) { return v.at(k).get<std::string>(); };
        const auto s    = JoinSecret::derive(text("code"));
        const auto kind = text("kind") == "offer" ? Kind::Offer : Kind::Answer;
        const std::string name = text("code") + " " + text("kind");
        check(name + ": room", s && s->room() == text("room"));
        if (!s) continue;
        check(name + ": sealed", s->seal_with(nonce_from(text("nonce")), kind, text("session"),
                                              text("plain")) == text("box"));
        const auto plain = s->open(kind, text("session"), text("box"));
        check(name + ": opened", plain && *plain == text("plain"));
    }

    std::puts("-- anything else doesn't open");
    const auto s     = JoinSecret::derive("XHF4-SD45-45DH");
    const auto other = JoinSecret::derive("XHF4-SD45-45DJ");
    check("not a code", !JoinSecret::derive("nonsense"));
    if (s && other) {
        const auto box = s->seal(Kind::Offer, "attempt", "hello");
        check("opens", s->open(Kind::Offer, "attempt", box) == std::optional<std::string>{"hello"});
        check("a new nonce every time", box != s->seal(Kind::Offer, "attempt", "hello"));
        check("as an answer", !s->open(Kind::Answer, "attempt", box));
        check("in another attempt", !s->open(Kind::Offer, "attempt2", box));
        check("with another code", !other->open(Kind::Offer, "attempt", box));
        bool any = false;
        // Not the last character: some of its bits aren't part of the message.
        for (std::size_t i = 0; i + 1 < box.size(); ++i) {
            auto bad = box;
            bad[i] = bad[i] == 'A' ? 'B' : 'A';
            any = any || s->open(Kind::Offer, "attempt", bad).has_value();
        }
        check("with any character changed", !any);
        check("cut short", !s->open(Kind::Offer, "attempt", box.substr(0, box.size() - 4)));
        check("empty", !s->open(Kind::Offer, "attempt", ""));
        check("not base64", !s->open(Kind::Offer, "attempt", "!!!"));
    }

    std::printf("\n%s\n", failures ? "FAILED" : "ALL PASSED");
    return failures ? 1 : 0;
}
