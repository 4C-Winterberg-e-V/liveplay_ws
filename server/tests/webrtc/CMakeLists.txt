# WebRTC feasibility probe: a project of its own, so the server's build doesn't
# change until WebRTC is part of it. See README.md.
cmake_minimum_required(VERSION 3.21)

set(LIVEPLAY_SERVER_DIR "${CMAKE_CURRENT_SOURCE_DIR}/../..")
set(VCPKG_OVERLAY_PORTS "${LIVEPLAY_SERVER_DIR}/ports" CACHE STRING "")
if(CMAKE_HOST_APPLE)  # same macOS floor as the server
    set(CMAKE_OSX_DEPLOYMENT_TARGET "13.3" CACHE STRING "Minimum macOS version")
    set(VCPKG_OVERLAY_TRIPLETS "${LIVEPLAY_SERVER_DIR}/triplets" CACHE STRING "")
endif()

project(liveplay-webrtc-probe LANGUAGES C CXX)

set(CMAKE_CXX_STANDARD 20)
set(CMAKE_CXX_STANDARD_REQUIRED ON)
set(CMAKE_CXX_EXTENSIONS OFF)

if(MSVC)
    add_compile_options(/W4 /permissive- /Zc:__cplusplus /utf-8)
    add_compile_definitions(NOMINMAX WIN32_LEAN_AND_MEAN _WIN32_WINNT=0x0A00)
else()
    add_compile_options(-Wall -Wextra -Wpedantic)
endif()

find_package(Threads REQUIRED)
find_package(nlohmann_json CONFIG REQUIRED)
find_package(LibDataChannel CONFIG REQUIRED)

add_executable(liveplay-webrtc-probe probe.cpp)
target_link_libraries(liveplay-webrtc-probe PRIVATE
    LibDataChannel::LibDataChannel
    nlohmann_json::nlohmann_json
    Threads::Threads
)
if(UNIX AND NOT APPLE)
    # Like the server: glibc stays the only library with a version floor.
    target_link_options(liveplay-webrtc-probe PRIVATE -static-libstdc++ -static-libgcc)
endif()
