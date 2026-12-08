#!/bin/sh
set -eu

toolchain=1.100.0
bindgen_version=$(sed -n 's/^wasm-bindgen = "=\([^"]*\)"$/\1/p' wasm/Cargo.toml)
if [ -z "$bindgen_version" ]; then
  echo "Expected a pinned wasm-bindgen version in wasm/Cargo.toml" >&2
  exit 1
fi

export PATH="${CARGO_HOME:-$HOME/.cargo}/bin:$PATH"
if ! command -v rustup >/dev/null 2>&1; then
  installer=$(mktemp)
  trap 'rm -f "$installer"' EXIT
  curl --proto '=https' --tlsv1.2 --retry 3 -fsSL https://sh.rustup.rs -o "$installer"
  sh "$installer" -y --no-modify-path --profile minimal --default-toolchain none
fi

export RUSTUP_TOOLCHAIN="$toolchain"
rustup toolchain install "$toolchain" --profile minimal --target wasm32-unknown-unknown
if [ "$(wasm-bindgen --version 2>/dev/null || true)" != "wasm-bindgen $bindgen_version" ]; then
  cargo install --locked --version "$bindgen_version" wasm-bindgen-cli
fi
npm run build
