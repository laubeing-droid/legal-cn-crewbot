#!/usr/bin/env bash
set -euo pipefail
umask 077
dir="${CREWBOT_LOCAL_VOICE:?请先将 CREWBOT_LOCAL_VOICE 指向仓库外的模型目录}"
mkdir -p "$dir"
cd "$dir"
download_model() {
  local url="https://github.com/k2-fsa/sherpa-onnx/releases/download/$1/$2.tar.bz2"
  if [[ ! -f "$2.tar.bz2" ]]; then
    curl -fsSL --proto '=https' --proto-redir '=https' -o "$2.part" "$url"
    mv "$2.part" "$2.tar.bz2"
  fi
  echo "$3  $2.tar.bz2" | sha256sum --check -
  tar -xjf "$2.tar.bz2"
}
download_model asr-models sherpa-onnx-paraformer-zh-small-2024-03-09 da92b3db5218c5be53aad53e57d1b6e63e7fc98a0e054fbdd6dbe18e9c6b1450
download_model tts-models vits-melo-tts-zh_en 826530766943389dad1512371db97997f51676922039268178105d79b5db8217
