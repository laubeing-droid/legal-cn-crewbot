#!/usr/bin/env bash
# Optional Linux x64 desktop test model. No weights or engine in the product.
set -euo pipefail
umask 077
work="${CREWBOT_LLM_CACHE:-${XDG_CACHE_HOME:-$HOME/.cache}/crewbot/local-llm}"
mkdir -p "$work"
cd "$work"
fetch_checked(){
  local name=$1 source=$2 digest=$3
  if [[ ! -f $name ]]; then
    curl -fsSL --proto '=https' --proto-redir '=https' -o "$name.part" "$source"
    echo "$digest  $name.part" | sha256sum -c -
    mv "$name.part" "$name"
  fi
  echo "$digest  $name" | sha256sum -c -
}
runtime=llama-b13801-bin-ubuntu-x64.tar.gz
name="${CREWBOT_TOOLS_MODEL:-Qwen3-4B-Instruct-2507}"
model="$name-Q4_K_M.gguf"
fetch_checked "$runtime" "https://github.com/ggml-org/llama.cpp/releases/download/b13801/$runtime" \
  55a4deab44cd11f9543c1f081e48155137dcc11d4a887116a86aa85b0e85b48f
case $name in
  Qwen3-1.7B)
    port=19895
    fetch_checked "$model" "https://github.com/Angusatgithub/rambla-models/releases/download/models-v4/$model" \
      670a3c9f67783b7323c11c51a9ceebfaa1e67273111ce949cf2dee0437de1894
    ;;
  Qwen3-4B-Instruct-2507)
    port=19896
    base=https://github.com/dream-gh-org/dream-models/releases/download/brain-qwen3-4b-instruct-2507-q4km
    digest=3605803b982cb64aead44f6c1b2ae36e3acdb41d8e46c8a94c6533bc4c67e597
    if [[ ! -f $model ]]; then
      fetch_checked "$model.part0" "$base/$model.part0" 68236b4def6670ea617e7f1ff948a5874fb0f1cc65203bb860fac576ef7d7bd1
      fetch_checked "$model.part1" "$base/$model.part1" e3628a6cf08a1f537bec8103ac146bb5a762c7bcc1e04febf14114964387c1aa
      cat "$model.part0" "$model.part1" > "$model.tmp"
      echo "$digest  $model.tmp" | sha256sum -c -
      mv "$model.tmp" "$model"
      rm "$model.part0" "$model.part1"
    fi
    echo "$digest  $model" | sha256sum -c -
    ;;
  *) echo '仅支持 Qwen3-1.7B 或 Qwen3-4B-Instruct-2507' >&2; exit 1 ;;
esac
mkdir -p "engine-$port"
tar -xzf "$runtime" -C "engine-$port"
exec "./engine-$port"/llama-b13801/llama-server -m "$model" -a "$name" --host 127.0.0.1 --port "$port" \
  --no-webui -c 8192 -t 3 -np 1 --temp 0 --seed 42 --reasoning off --metrics --jinja --log-disable
