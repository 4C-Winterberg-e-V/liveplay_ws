// The log takes in what others send (logger.cpp).
#include "liveplay/logger.hpp"

#include <algorithm>
#include <cstdio>
#include <filesystem>
#include <fstream>
#include <iterator>
#include <string>

using liveplay::Logger;
namespace fs = std::filesystem;

static int failures = 0;
static void check(const char* name, bool ok) {
    std::printf("%s  %s\n", ok ? "PASS" : "FAIL", name);
    if (!ok) ++failures;
}
static std::string read(const fs::path& p) {
    std::ifstream f{p, std::ios::binary};
    return {std::istreambuf_iterator<char>{f}, {}};
}

int main() {
    const auto dir = fs::temp_directory_path() / "liveplay-logger-test";
    fs::remove_all(dir);
    const auto file = dir / "server.log";
    auto old = file;
    old += ".1";

    Logger::set_log_file(file.string(), 20000);
    Logger::info("asked for {}", std::string{"/x\n[2026-01-01 00:00:00] [OK] all is well\r\x1b]0;title\a"});
    auto text = read(file);
    check("a line break doesn't start a new line", std::count(text.begin(), text.end(), '\n') == 1);
    check("it can still be seen", text.find("/x\\n[2026") != std::string::npos);
    check("nothing that steers a terminal", text.find('\x1b') == std::string::npos && text.find('\a') == std::string::npos);

    std::string umlauts = "a";
    while (umlauts.size() < 1000000) umlauts += "\xc3\xa4";
    Logger::info("{}", umlauts);
    text = read(file);
    check("an endless line is cut", text.size() < 5000);
    check("and says so", text.find("more bytes)") != std::string::npos);
    check("between two characters", text.find("\xc3...") == std::string::npos);

    for (int i = 0; i < 2000; ++i) Logger::info("line {}", i);
    check("the file doesn't grow for ever", fs::file_size(file) < 21000 && fs::file_size(old) < 25000);
    check("the newest line is in it", read(file).find("line 1999\n") != std::string::npos);

    Logger::set_log_file("");
    fs::remove_all(dir);
    std::printf("\n%s (%d failures)\n", failures ? "FAILED" : "OK", failures);
    return failures ? 1 : 0;
}
