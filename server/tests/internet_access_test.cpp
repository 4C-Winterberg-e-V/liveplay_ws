// Remote access over the internet on, off and with a new code
// (core/internet_access.hpp).
#include "liveplay/core/internet_access.hpp"
#include "liveplay/core/join_code.hpp"
#include "liveplay/core/secrets.hpp"

#include <chrono>
#include <cstdio>
#include <filesystem>
#include <fstream>
#include <iterator>
#include <string>

#if !defined(_WIN32)
#  include <sys/stat.h>
#endif

using namespace liveplay::core;
namespace fs = std::filesystem;

static int failures = 0;
static void check(const std::string& name, bool ok) {
    std::printf("%s  %s\n", ok ? "PASS" : "FAIL", name.c_str());
    if (!ok) ++failures;
}
static std::string read(const fs::path& p) {
    std::ifstream in{p, std::ios::binary};
    return {std::istreambuf_iterator<char>{in}, {}};
}

int main() {
    const auto dir = fs::temp_directory_path() /
        ("liveplay-internet-" +
         std::to_string(std::chrono::steady_clock::now().time_since_epoch().count()));
    fs::create_directories(dir);
    const auto file = dir / "internet-access.json";
    secrets::set_key_path(dir / "secret.key");
    // What a restart would find.
    const auto restarted = [&](bool expect_ok = true) {
        InternetAccess a;
        a.set_path(file);
        check(expect_ok ? "  loads" : "  says it can't be loaded", a.load() == expect_ok);
        return a.access();
    };

    InternetAccess a;
    a.set_path(file);
    check("no file: loads", a.load());
    check("off by default", !a.access());
    check("no code to replace while off", !a.replace() && !a.access());

    check("turns on", a.enable());
    const auto first = a.access();
    check("has a code", first && normalize_join_code(first->code));
    check("has a host token", first && first->host_token.size() == 43);
    if (!first) return 1;
    check("turning on again keeps the code", a.enable() && a.access()->code == first->code);
    auto again = restarted();
    check("the same after a restart",
          again && again->code == first->code && again->host_token == first->host_token);

    const auto text = read(file);
    check("neither is readable in the file",
          text.find(first->code) == std::string::npos &&
          text.find(*normalize_join_code(first->code)) == std::string::npos &&
          text.find(first->host_token) == std::string::npos);
#if !defined(_WIN32)
    struct stat st{};
    check("the file is this account's only", ::stat(file.c_str(), &st) == 0 && (st.st_mode & 077) == 0);
#endif

    check("replaces the code", a.replace());
    const auto second = a.access();
    check("both are new", second && second->code != first->code && second->host_token != first->host_token);
    again = restarted();
    check("the new one after a restart", again && second && again->code == second->code);

    // The folder the file goes to is gone, and a file is in its place.
    InternetAccess stuck;
    std::ofstream{dir / "blocked"} << "x";
    stuck.set_path(dir / "blocked" / "internet-access.json");
    check("can't be stored: stays off", !stuck.enable() && !stuck.access());

    check("turns off", a.disable() && !a.access());
    check("off after a restart", !restarted());
    check("nothing of the code is left", read(file).find("code") == std::string::npos);
    check("on again: a new code", a.enable() && a.access()->code != second->code);

    std::puts("-- files that can't be used");
    const auto good = read(file);
    secrets::set_key_path(dir / "other.key");
    secrets::ensure_key();
    check("from another machine: off", !restarted(false));
    check("  and left alone", read(file) == good);
    secrets::set_key_path(dir / "secret.key");
    check("usable again with the right key", restarted().has_value());
    for (const char* bad : {"", "{", "[]", "{}", R"({"enabled":true})", R"({"enabled":"yes"})",
                            R"({"enabled":true,"code":"XHF4-SD45-45DH","hostToken":"x"})"}) {
        std::ofstream{file, std::ios::trunc} << bad;
        check(std::string{"off: "} + bad, !restarted(false));
    }

    std::error_code ec;
    fs::remove_all(dir, ec);
    std::printf("\n%s\n", failures ? "FAILED" : "ALL PASSED");
    return failures ? 1 : 0;
}
