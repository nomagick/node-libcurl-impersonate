#!/usr/bin/env bash
set -euo pipefail
cd "$(cd "$(dirname "$(readlink -f "${BASH_SOURCE[0]}")")" && pwd -P)/.."

# no action required if binding exists
if [[ -f lib/binding/node_libcurl.node ]]; then
  exit
fi

build_curl_impersonate() {
  if [[ "${CI:-}" != "true" ]] && [[ -f deps/curl-impersonate/build/curl-impersonate/lib/libcurl-impersonate.a ]]; then
    return
  fi
  scripts/build.sh
}

# Development and CI only: building needs the curl-impersonate submodule.
build_from_source() {
  if [[ ! -f deps/curl-impersonate/Makefile ]]; then
    if [[ -d .git ]] && [[ -f .gitmodules ]]; then
      git submodule update --init --recursive
    else
      echo "node-libcurl: building from source needs a git checkout of the repository," >&2
      echo "node-libcurl: with the deps/curl-impersonate submodule." >&2
      exit 1
    fi
  fi
  build_curl_impersonate
  # binding.gyp copies the built module to module_path.
  node "$(node -p "require.resolve('node-gyp/bin/node-gyp.js')")" rebuild \
    --module_name=node_libcurl \
    --module_path="$PWD/lib/binding" \
    --curl_static_build=true
}

if [[ "${npm_config_build_from_source:-}" == "true" ]]; then
  build_from_source
elif ! node scripts/download-binding.js; then
  version=$(node -p "require('./package.json').version")
  platform=$(node -p "process.platform + '-' + process.arch")
  echo "node-libcurl: no prebuilt binary is available for v$version on $platform." >&2
  echo "node-libcurl: prebuilt binaries are published for macOS arm64 and Linux x64 and arm64." >&2
  echo "node-libcurl: to build it yourself, clone the repository and install with npm_config_build_from_source=true." >&2
  exit 1
fi
